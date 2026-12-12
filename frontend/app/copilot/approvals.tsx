"use client";
import { useCallback, useState } from "react";
import Link from "next/link";
import { Badge, Button, ConfirmDialog, DataTable, Empty, ErrorBox, LiveRegion, Skeleton, useBoot, useToast, type Column } from "../../components/ui";
import { ApiError, api, newIdemKey } from "../../lib/api";

/** One row of `GET /approvals`. */
export type Approval = {
  id: string;
  resource: string;
  resourceId: string;
  resourceCode?: string;
  status: string;
  tier: string;
  requestedBy: string;
  decidedBy: string;
  reason: string;
  requiresHumanReview: boolean;
  createdAt: string;
};

//: Where this resource type lives on a list page. No per-id detail route
//: exists for any of these yet (only Suppliers has one), so this links to the
//: list rather than a dead URL.
const RESOURCE_PATH: Record<string, string> = {
  requisition: "/requisitions",
  purchase_order: "/orders",
  invoice: "/orders",
};

function documentLabel(a: Approval): string {
  return a.resourceCode ? `${a.resourceCode}` : `${a.resource} ${a.resourceId.slice(0, 8)}`;
}

/** Human-readable name for the kind of document an approval is about.
 *
 *  The Document column shows the code — `REQ-…`, `PO-…` — and the type was
 *  encoded only in that prefix. A prefix is a convention, not a label: the
 *  queue mixes requisitions, purchase orders and AI action requests, and
 *  approving a purchase order and approving a requisition are different acts
 *  with different consequences. The type is now stated in its own column
 *  rather than left for the reader to infer. */
const RESOURCE_LABEL: Record<string, string> = {
  requisition: "Requisition",
  purchase_order: "Purchase order",
  invoice: "Invoice",
  rfq: "RFQ",
  quote: "Quote",
  award: "Award",
  contract: "Contract",
  supplier: "Supplier",
  document: "Document",
  catalog: "Catalogue item",
  budget: "Budget",
  integration: "Integration",
  webhook: "Webhook",
};

export function resourceLabel(resource: string): string {
  const known = RESOURCE_LABEL[resource];
  if (known) return known;
  // AI action requests are stored as `ai:<action>`.
  if (resource.startsWith("ai:")) return `AI: ${resource.slice(3)}`;
  // An unrecognised type still gets a readable label rather than a raw key.
  const words = resource.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : resource;
}

const TONE: Record<string, "ok" | "warn" | "bad" | "info"> = {
  requested: "warn", approved: "ok", rejected: "bad",
};

export default function Approvals() {
  const [rows, setRows] = useState<Approval[]>([]);
  const [busyId, setBusyId] = useState("");
  const [err, setErr] = useState("");
  const [notice, setNotice] = useState("");
  // Rejection needs a written reason (the API refuses one without it), so the
  // reason box is per-row and only shown while a rejection is being composed.
  const [rejecting, setRejecting] = useState("");
  const [reason, setReason] = useState("");
  const toast = useToast();
  /** The approval awaiting confirmation. Approving releases the underlying
   *  document — a requisition, a purchase order — and is recorded against the
   *  approver, so it is stated before it happens. Rejection already had a gate:
   *  it needs a written reason. */
  const [confirming, setConfirming] = useState<Approval | null>(null);

  const [nextCursor, setNextCursor] = useState("");
  const load = useCallback(async (cursor = "") => {
    setErr("");
    try {
      const r = await api<Approval[]>(`/api/v1/approvals?status=requested&limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      setRows((prev) => cursor ? [...prev, ...(r.data ?? [])] : (r.data ?? []));
      setNextCursor(r.pagination?.nextCursor ?? "");
    } catch (e) {
      // A 403 means this caller is not an approver. It must not masquerade as
      // an empty queue ("Nothing waiting on you") for a role that cannot see
      // the queue at all.
      if (e instanceof ApiError && e.status === 403) {
        setRows([]);
        setNextCursor("");
        setErr("Your role cannot view the approval queue.");
      } else setErr(e instanceof Error ? e.message : "Approval queue unavailable");
    }
  }, []);

  // `useBoot` owns the first invocation and the auth gate; a plain effect that
  // calls setState directly is exactly what the react-hooks lint rule blocks.
  // After a decision we call `load()` again from the handler, where it belongs.
  const { state } = useBoot(load);
  const ready = state === "ok";

  async function decide(a: Approval, approve: boolean) {
    const id = a.id;
    if (!approve && !reason.trim()) {
      setErr("A rejection needs a written reason.");
      // Announced as an error, because the button looks like it was pressed and
      // nothing happened. Without this the user cannot tell the difference
      // between a rejected keystroke and a hung request.
      toast("bad", "A rejection needs a written reason.");
      return;
    }
    setBusyId(id);
    setErr("");
    setNotice("");
    try {
      // AI-filed approvals (resource `ai:<action>`) live behind their own
      // decide route; the purchase queue rejects them.
      const path = a.resource.startsWith("ai:") ? `/api/v1/ai/approvals/${id}/decide` : `/api/v1/approvals/${id}/decide`;
      const r = await api<{ id: string; status: string; resourceStatus?: string }>(
        path,
        {
          method: "POST",
          idemKey: newIdemKey(),
          body: JSON.stringify({ approve, reason: reason.trim() }),
        },
      );
      setNotice(`Approval ${r.data.status}${r.data.resourceStatus ? ` · document is now ${r.data.resourceStatus}` : ""}.`);
      toast(
        r.data.status === "approved" ? "ok" : "warn",
        `Approval ${r.data.status}${r.data.resourceStatus ? ` — document is now ${r.data.resourceStatus}` : ""}.`,
      );
      setRejecting("");
      setReason("");
      await load();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Decision failed";
      setErr(msg);
      // A failed decision is the one result the user must not miss, so it is
      // also an assertive toast rather than only the inline ErrorBox.
      toast("bad", msg);
    } finally {
      setBusyId("");
    }
  }

  const columns: Column<Approval>[] = [
    {
      key: "type", header: "Type", render: (a: Approval) => <span className="mono">{resourceLabel(a.resource)}</span>,
    },
    {
      key: "resource", header: "Document",
      render: (a: Approval) => RESOURCE_PATH[a.resource] ? (
        <Link href={RESOURCE_PATH[a.resource]} className="mono">{documentLabel(a)}</Link>
      ) : <span className="mono">{documentLabel(a)}</span>,
    },
    { key: "tier", header: "Tier", render: (a: Approval) => <Badge tone="info">{a.tier}</Badge> },
    { key: "requestedBy", header: "Requested by", render: (a: Approval) => <span className="mono">{a.requestedBy}</span> },
    { key: "status", header: "Status", render: (a: Approval) => <Badge tone={TONE[a.status] ?? "info"}>{a.status}</Badge> },
    {
      key: "actions",
      header: "Decision",
      render: (a: Approval) => (
        <span className="toolbar" style={{ gap: 6 }}>
          <Button
            variant="success"
            size="sm"
            loading={busyId === a.id}
            disabled={busyId === a.id}
            onClick={() => setConfirming(a)}
          >
            Approve
          </Button>
          <Button
            variant="danger"
            size="sm"
            aria-pressed={rejecting === a.id}
            disabled={busyId === a.id}
            onClick={() => { setRejecting(rejecting === a.id ? "" : a.id); setReason(""); }}
          >
            Reject
          </Button>
          {rejecting === a.id ? (
            <span className="toolbar" style={{ gap: 6 }}>
              <label className="sr-only" htmlFor={`reason-${a.id}`}>Reason for rejection</label>
              <input
                id={`reason-${a.id}`}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Why is this rejected?"
                style={{ minWidth: 200 }}
              />
              <Button size="sm" variant="danger" loading={busyId === a.id} disabled={busyId === a.id} onClick={() => decide(a, false)}>
                Confirm rejection
              </Button>
            </span>
          ) : null}
        </span>
      ),
    },
  ];

  return (
    <section aria-labelledby="approvals-heading">
      <h2 id="approvals-heading" className="sr-only">Pending approvals</h2>

      <LiveRegion>
        {err ? <ErrorBox message={err} /> : null}
        {notice ? <p style={{ color: "var(--ok, #0f766e)", fontSize: 13 }}>{notice}</p> : null}
      </LiveRegion>

      {state === "loading" ? <Skeleton rows={2} label="Loading approvals" /> : !ready ? (
        <p style={{ color: "var(--muted)", fontSize: 12 }}>
          Sign in with an approver role to see anything waiting on a decision.
        </p>
      ) : (
        <DataTable
          caption="Pending approvals"
          rows={rows}
          rowKey={(a) => a.id}
          columns={columns}
          empty={
            <Empty
              title="Nothing waiting on you"
              hint="Requisitions, purchase orders and copilot filings that need a decision land here."
            />
          }
        />
      )}
      {ready && nextCursor ? (
        <button className="ghost" style={{ marginTop: 8 }} onClick={() => void load(nextCursor)}>
          Load more approvals
        </button>
      ) : null}

      <ConfirmDialog
        open={!!confirming}
        title="Approve this request?"
        confirmLabel="Approve"
        busy={!!confirming && busyId === confirming.id}
        onCancel={() => setConfirming(null)}
        onConfirm={async () => {
          const a = confirming;
          if (!a) return;
          setConfirming(null);
          await decide(a, true);
        }}
        body={
          <>
            Approving releases <strong className="mono">{confirming ? documentLabel(confirming) : ""}</strong>{" "}
            at tier <strong>{confirming?.tier}</strong>, requested by{" "}
            <strong className="mono">{confirming?.requestedBy}</strong>.
            <br />
            <br />
            The decision is written to the audit chain under your name and cannot be withdrawn
            from this screen.
          </>
        }
      />
    </section>
  );
}
