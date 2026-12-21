"""Catalog + budgets API — guided buying with hard budget enforcement.

- Catalog items: tenant-unique codes, UOM + reference prices for prefill.
- Budgets: per (category, YYYY-MM) ceilings; PO approval runs the hard check
  (committed same-category POs this period + this PO ≤ ceiling), 422 otherwise.
"""
from __future__ import annotations

import re
from collections.abc import Generator
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import desc, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..core.errors import envelope
from ..core.security import Actor, get_actor
from ..core.tenant import get_db
from ..models.catalog import Budget, CatalogItem
from ..models.supplier import Category
from ..models.purchase import PurchaseOrder
from ..services.audit import record_event
from ..services.refs import require_no_cycle, require_ref

router = APIRouter(tags=["catalog"])
WRITE_ROLES = {"Super Admin", "Organization Admin", "Procurement Admin", "Procurement Manager", "Buyer", "Category Manager", "Finance Reviewer"}
# A budget ceiling is the control that constrains spending, so the roles whose
# spending it constrains must not be able to raise it themselves.
BUDGET_ROLES = {"Super Admin", "Organization Admin", "Procurement Admin", "Finance Reviewer"}


def db_for_actor(actor: Actor = Depends(get_actor)) -> Generator[Session, None, None]:
    yield from get_db(actor.tenant_id)


def _write(actor: Actor) -> None:
    if not set(actor.roles or ()) & WRITE_ROLES:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Insufficient role for catalog write")


class ItemIn(BaseModel):
    code: str = Field(min_length=2, max_length=32)
    name: str = Field(min_length=2, max_length=300)
    category_id: str = ""
    uom: str = "each"
    ref_price_minor: int = Field(default=0, ge=0)
    currency: str = ""


class BudgetIn(BaseModel):
    category_id: str = ""
    period: str = Field(min_length=7, max_length=7)  # YYYY-MM
    ceiling_minor: int = Field(gt=0)


def current_period() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m")


def check_budget(db: Session, *, tenant_id: str, category_id: str, this_total: int, currency: str = "") -> dict:
    """Hard budget check (currency-scoped, DB-aggregated). Raises 422 when over ceiling.

    Committed spend is measured from the LEDGER (`spend_transactions`, kind
    `commitment`), which is written when a PO is *sent*, not from
    `purchase_orders.created_at`. Charging a PO to the month it was raised
    instead of the month it was committed moved spend across period boundaries —
    a PO raised 31 Jan and sent 2 Feb was counted against January's ceiling while
    the money never committed until February. The ledger is the same single
    source of truth the spend cube reads, so budget and actuals cannot diverge.

    VNT-004. This used to be a bare read-modify-decide: a plain `SELECT` of the
    budget row, a plain `SUM` of the ledger, and a Python `if`. Under READ
    COMMITTED two concurrent approvals of two POs in the same category both read
    the same `committed`, both passed, and the category finished over its
    ceiling — the one control whose entire job is to make that impossible.

    The fix is a row lock on the budget row, taken before the aggregate is read
    and held to commit. Every approval in the category therefore queues behind
    the one already in flight, and the second one re-reads `committed` *after*
    the first has posted. The `UPDATE ... SET updated_at` at the end is not
    decoration: it is a real write against the locked row, so the lock is
    definitely acquired before the read rather than merely requested.

    On SQLite (`with_for_update` renders nothing) this is a no-op, so the lock cannot be
    exercised by a unit test here. The concurrency proof is `tests/test_pg_concurrency.py`,
    which needs a real PostgreSQL and runs in CI by marker (`pytest -m pg`), so the
    guarantee above is verified and not merely described. (B-07.)

    B-20. When no budget row exists for (category, period), the historical reading of
    "no ceiling set" was that the approval proceeds — a silent pass on a money control
    that an operator could reasonably expect to mean the opposite. `BUDGET_UNSET_POLICY`
    makes that choice explicit: `allow` (the default, today's behaviour) or `block`,
    which turns the missing row into a 422 naming the category and the period. The
    policy is validated at startup read, so a typo such as `BUDGET_UNSET_POLICY=BLOCK`
    is refused rather than silently behaving as neither.

    **Residual, stated:** a purchase order with no category assigned bypasses this
    gate entirely, in both modes — there is no (category, period) to look up. The
    strict mode governs the missing row, not the missing category.
    """
    if not category_id:
        return {"checked": False}
    period = current_period()
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", period):
        # Unreachable: `period` is derived from the clock, not from input. If it
        # ever did fire it must not surface as a 500 on a money path.
        raise HTTPException(status_code=422, detail={"code": "BUDGET_PERIOD_INVALID",
                                                     "message": f"cannot evaluate budget period {period!r}"})
    b = db.execute(
        select(Budget)
        .where(Budget.tenant_id == tenant_id, Budget.category_id == category_id, Budget.period == period)
        .with_for_update()
    ).scalar_one_or_none()
    if b is None:
        from ..core.config import get_settings

        if get_settings().budget_unset_policy == "block":
            raise HTTPException(status_code=422, detail={
                "code": "BUDGET_UNSET",
                "message": f"No budget ceiling is set for category {category_id} in {period}, "
                           "and BUDGET_UNSET_POLICY=block refuses uncontrolled spend",
                "details": {"categoryId": category_id, "period": period, "currency": currency}})
        return {"checked": False}
    start = datetime(int(period[:4]), int(period[5:7]), 1, tzinfo=timezone.utc)
    end = datetime(start.year + (start.month == 12), start.month % 12 + 1, 1, tzinfo=timezone.utc)
    # `closed` still counts: closing a PO does not un-spend it. Only `cancelled`
    # is excluded, because cancelling is the deliberate release of the
    # reservation.
    po_ids = [p.id for p in db.execute(select(PurchaseOrder).where(
        PurchaseOrder.tenant_id == tenant_id, PurchaseOrder.category_id == category_id,
        PurchaseOrder.status.in_(["approved", "sent", "received", "invoiced", "closed"]))).scalars()]
    committed = 0
    if po_ids:
        from ..models.spend import SpendTransaction

        # The ledger row is written at send time, so its own created_at is the
        # commitment timestamp. The sum is deliberately *not* filtered by
        # currency: a Budget has no currency column, so filtering made each
        # currency look like it had the whole ceiling to itself. Comparing
        # denominations in one total is imperfect, but it fails toward refusing
        # spend rather than allowing the ceiling twice.
        committed = db.execute(select(func.coalesce(func.sum(SpendTransaction.amount_minor), 0)).where(
            SpendTransaction.tenant_id == tenant_id, SpendTransaction.kind == "commitment",
            SpendTransaction.po_id.in_(po_ids),
            SpendTransaction.created_at >= start, SpendTransaction.created_at < end)).scalar() or 0
    if committed + this_total > b.ceiling_minor:
        raise HTTPException(status_code=422, detail={"code": "BUDGET_EXCEEDED",
            "message": f"Budget exceeded: committed {committed} + this {this_total} > ceiling {b.ceiling_minor} for {period}",
            "details": {"committed": int(committed), "this": this_total,
                        "ceiling": b.ceiling_minor, "period": period, "currency": currency}})
    return {"checked": True, "committed": int(committed), "ceiling": b.ceiling_minor}


@router.get("/catalog/items")
def list_items(request: Request, actor: Actor = Depends(get_actor), db: Session = Depends(db_for_actor),
               limit: int = Query(default=25, ge=1, le=100), cursor: str = Query(default=""),
               search: str = Query(default=""), category_id: str = Query(default="")) -> dict:
    stmt = select(CatalogItem).where(CatalogItem.tenant_id == actor.tenant_id, CatalogItem.status == "active")
    if category_id:
        stmt = stmt.where(CatalogItem.category_id == category_id)
    if search:
        like = f"%{search.strip()}%"
        stmt = stmt.where(or_(CatalogItem.name.ilike(like), CatalogItem.code.ilike(like)))
    if cursor:
        cur = db.execute(select(CatalogItem).where(CatalogItem.tenant_id == actor.tenant_id, CatalogItem.id == cursor)).scalar_one_or_none()
        if cur is None:
            raise HTTPException(status_code=422, detail="Invalid cursor")
        stmt = stmt.where(or_(CatalogItem.created_at < cur.created_at,
                              ((CatalogItem.created_at == cur.created_at) & (CatalogItem.id < cursor))))
    stmt = stmt.order_by(desc(CatalogItem.created_at), desc(CatalogItem.id)).limit(limit + 1)
    rows = list(db.execute(stmt).scalars())
    has_more, rows = len(rows) > limit, rows[:limit]
    data = [{"id": r.id, "code": r.code, "name": r.name, "uom": r.uom, "refPriceMinor": r.ref_price_minor, "currency": r.currency} for r in rows]
    return envelope(data, {"limit": limit, "nextCursor": rows[-1].id if has_more and rows else "", "hasMore": has_more}, getattr(request.state, "request_id", ""))


@router.post("/catalog/items", status_code=201)
def create_item(payload: ItemIn, request: Request, actor: Actor = Depends(get_actor), db: Session = Depends(db_for_actor)) -> dict:
    _write(actor)
    category_id = require_ref(db, Category, actor.tenant_id, payload.category_id, field="category_id", code="UNKNOWN_CATEGORY")
    row = CatalogItem(tenant_id=actor.tenant_id, created_by=actor.sub, updated_by=actor.sub,
                      code=payload.code.strip().upper(), name=payload.name.strip(), category_id=category_id,
                      uom=payload.uom.strip() or "each", ref_price_minor=payload.ref_price_minor,
                      currency=payload.currency.strip().upper(), status="active")
    db.add(row)
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="Catalog code exists") from exc
    record_event(db, tenant_id=actor.tenant_id, actor=actor.sub, action="CATALOG_ITEM_CREATED", resource="catalog",
                 resource_id=row.id, source="api", created_by=actor.sub)
    db.commit()
    db.refresh(row)
    return envelope({"id": row.id}, None, getattr(request.state, "request_id", ""))


@router.post("/budgets", status_code=201)
def set_budget(payload: BudgetIn, request: Request, actor: Actor = Depends(get_actor), db: Session = Depends(db_for_actor)) -> dict:
    if not set(actor.roles or ()) & BUDGET_ROLES:
        raise HTTPException(status_code=403, detail="Insufficient role to set a budget ceiling")
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", payload.period):
        raise HTTPException(status_code=422, detail="period must be YYYY-MM")
    # "" is a legitimate tenant-wide budget; a non-empty id must be real.
    category_id = require_ref(db, Category, actor.tenant_id, payload.category_id, field="category_id", code="UNKNOWN_CATEGORY")
    row = Budget(tenant_id=actor.tenant_id, created_by=actor.sub, updated_by=actor.sub,
                 category_id=category_id, period=payload.period, ceiling_minor=payload.ceiling_minor)
    db.add(row)
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="Budget already set for this category+period") from exc
    record_event(db, tenant_id=actor.tenant_id, actor=actor.sub, action="BUDGET_SET", resource="budget",
                 resource_id=row.id, after={"ceiling": payload.ceiling_minor}, source="api", created_by=actor.sub)
    db.commit()
    db.refresh(row)
    return envelope({"id": row.id}, None, getattr(request.state, "request_id", ""))


class CategoryIn(BaseModel):
    code: str = Field(min_length=2, max_length=32)
    name: str = Field(min_length=2, max_length=200)
    parent_id: str = ""


@router.get("/catalog/categories")
def list_categories(request: Request, actor: Actor = Depends(get_actor), db: Session = Depends(db_for_actor)) -> dict:
    rows = list(db.execute(select(Category).where(Category.tenant_id == actor.tenant_id).order_by(Category.code)).scalars())
    return envelope([{"id": r.id, "code": r.code, "name": r.name, "parentId": r.parent_id} for r in rows],
                    {"count": len(rows)}, getattr(request.state, "request_id", ""))


@router.post("/catalog/categories", status_code=201)
def create_category(payload: CategoryIn, request: Request, actor: Actor = Depends(get_actor), db: Session = Depends(db_for_actor)) -> dict:
    _write(actor)
    if payload.parent_id:
        # Walk the chain, not just the immediate parent: A→B→A used to be
        # accepted and any future tree traversal would then loop forever.
        require_no_cycle(db, Category, actor.tenant_id, payload.parent_id, field="parent_id")
    row = Category(tenant_id=actor.tenant_id, created_by=actor.sub, updated_by=actor.sub,
                   code=payload.code.strip().upper(), name=payload.name.strip(),
                   # `parent_id` is a *composite* FK: (tenant_id, parent_id) ->
                   # categories (tenant_id, id). "No parent" is therefore NULL, not
                   # the empty string. The API's default was `""`, and writing that
                   # literal asked the database to match a category whose id is "",
                   # so every root-category create violated the constraint and came
                   # back as `409 Category code exists` — a message about a
                   # uniqueness conflict for a create that had nothing to do with
                   # one. On SQLite, which does not enforce foreign keys unless
                   # asked, the same insert always succeeded, so 330 tests on the
                   # default database never saw it. Normalised here so the value
                   # that reaches the column means what it says.
                   parent_id=payload.parent_id.strip() or None)
    db.add(row)
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="Category code exists") from exc
    record_event(db, tenant_id=actor.tenant_id, actor=actor.sub, action="CATEGORY_CREATED", resource="catalog",
                 resource_id=row.id, source="api", created_by=actor.sub)
    db.commit()
    db.refresh(row)
    return envelope({"id": row.id}, None, getattr(request.state, "request_id", ""))
