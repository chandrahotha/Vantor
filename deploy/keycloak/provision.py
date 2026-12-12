#!/usr/bin/env python3
"""Provision the VANTOR Keycloak realm, idempotently, over the admin API.

Why this exists
---------------
VNT-036. `docker compose up` produced a Keycloak with no realm, no client and no
roles, so the documented quickstart could not issue a single token. The obvious
fix — hand Keycloak a JSON file via `--import-realm` — only gets you *most* of
the way, and the missing part is the one that matters:

* A realm file is static, so it cannot contain the service client's secret. The
  secret has to come from the environment, and `--import-realm` does not expand
  environment references.
* If the file names a literal placeholder as the secret, you have created a
  client whose secret is that literal string. That is strictly worse than having
  no client: it looks configured, and the first person to read the file learns
  the credential.
* If the file omits the secret, Keycloak generates a random one that nobody
  outside the container can read back, so the worker can never authenticate.
* `--import-realm` is also skipped when the realm already exists, so a restart
  after a secret rotation silently keeps the old credentials.

So the realm *shape* is imported from `realm-vantor.json`, and everything that
depends on a secret is reconciled here, through the admin API, on every start.
Running this twice is a no-op; running it after a rotation applies the rotation.

Usage (from inside the compose network):
    KEYCLOAK_URL=http://keycloak:8080 \
    KEYCLOAK_ADMIN=admin KEYCLOAK_ADMIN_PASSWORD=... \
    SERVICE_CLIENT_SECRET=... \
    python provision.py
"""
from __future__ import annotations

import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

REALM = os.environ.get("KEYCLOAK_REALM", "vantor")
BASE = os.environ.get("KEYCLOAK_URL", "http://keycloak:8080").rstrip("/")
ADMIN_USER = os.environ.get("KEYCLOAK_ADMIN", "admin")
ADMIN_PASSWORD = os.environ.get("KEYCLOAK_ADMIN_PASSWORD", "")
SERVICE_CLIENT_ID = os.environ.get("SERVICE_CLIENT_ID", "vantor-service")
SERVICE_CLIENT_SECRET = os.environ.get("SERVICE_CLIENT_SECRET", "")
#: Password for the realm's bootstrap human, supplied at deploy time.
#:
#: The realm file used to carry `admin`/`admin` in a committed credential, and
#: this script re-asserted it on every start. A published Super Admin password is
#: the whole identity story lost at once, so the template carries no credential
#: and this value is expected from the environment instead. Empty means the
#: bootstrap user cannot password-sign-in (an IdP-first deployment can leave it
#: unset); Compose sets it because the local stack signs in through it.
BOOTSTRAP_PASSWORD = os.environ.get("BOOTSTRAP_USER_PASSWORD", "")
#: The tenant the worker's service identity acts on (B-18: one worker, one
#: tenant). Stamped onto the service-account user, where the `tenant_id` claim
#: mapper reads it from — the API refuses a token that carries no tenant.
SERVICE_TENANT = os.environ.get("SERVICE_TENANT", "vantor-corp")
TEMPLATE = pathlib.Path(__file__).with_name("realm-vantor.json")

#: Where the browser app is served from, comma-separated.
#:
#: Keycloak refuses an authorization redirect to any origin that is not listed on
#: the client, and a realm file can only ever name `localhost` — so a deployment
#: on a real host could not complete a sign-in at all, in exactly the
#: `AUTH_MODE=oidc` mode that `.env.example` ships as the default. The redirect
#: list is therefore reconciled here from the environment on every start, the
#: same way the service secret is, rather than being frozen in JSON.
WEB_CLIENT_ID = os.environ.get("WEB_CLIENT_ID", "vantor-web")
WEB_ORIGINS = tuple(
    o.strip().rstrip("/")
    for o in os.environ.get("WEB_ORIGINS", "http://localhost:3000").split(",")
    if o.strip()
)

#: The only roles the worker's service account holds.
#:
#: VNT-024. This used to be `("Super Admin", "Procurement Admin",
#: "Procurement Manager")`, because the expiry roll required `Super Admin` and
#: the webhook drain required the operations roles. The result was a machine
#: account holding the platform's most powerful role, reachable by anything able
#: to read the secret out of the environment.
#:
#: `Service Identity` covers both of the worker's actual operations - the expiry
#: roll and the webhook drain - and nothing else. Least privilege for a scheduled
#: job is not a refinement; it is the difference between one leaked token and a
#: fully administrative one. Kept as data so the mapping is auditable rather than
#: implied by a string in a shell script.
SERVICE_ACCOUNT_ROLES = ("Service Identity",)


class Admin:
    """Minimal Keycloak admin-API client over urllib.

    Deliberately dependency-free: this image exists only to run this script, and
    adding a requests/httpx dependency would mean another thing to pin.
    """

    def __init__(self, base: str):
        self.base = base
        self.token: str | None = None

    def _request(self, method: str, path: str, body=None, *, raw_body=None):
        url = f"{self.base}{path}"
        data = None
        headers = {"Accept": "application/json"}
        if raw_body is not None:
            data = raw_body
            headers["Content-Type"] = "application/json"
        elif body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                payload = resp.read()
                return resp.status, (json.loads(payload) if payload else None)
        except urllib.error.HTTPError as exc:
            payload = exc.read()
            try:
                return exc.code, json.loads(payload)
            except (ValueError, TypeError):
                return exc.code, payload.decode("utf-8", "replace")

    def wait_ready(self, attempts: int = 60, delay: float = 5.0) -> None:
        """Block until the admin endpoint answers. Compose healthchecks are not
        a guarantee a dependent can rely on across restarts, so this waits too."""
        last = ""
        for attempt in range(attempts):
            try:
                with urllib.request.urlopen(
                    f"{self.base}/realms/master", timeout=5
                ) as resp:
                    if resp.status == 200:
                        print("==> keycloak is up")
                        return
            except (urllib.error.URLError, OSError) as exc:
                last = str(exc)
            print(f"    waiting for keycloak ({attempt + 1}/{attempts}) {last}")
            time.sleep(delay)
        raise SystemExit("keycloak did not become ready")

    def login(self) -> None:
        form = urllib.parse.urlencode(
            {
                "grant_type": "password",
                "client_id": "admin-cli",
                "username": ADMIN_USER,
                "password": ADMIN_PASSWORD,
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            f"{self.base}/realms/master/protocol/openid-connect/token",
            data=form,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                self.token = json.loads(resp.read())["access_token"]
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")
            raise SystemExit(
                f"admin login failed ({exc.code}): {detail}\n"
                f"Check KEYCLOAK_ADMIN / KEYCLOAK_ADMIN_PASSWORD in .env."
            ) from exc

    # -- realm -------------------------------------------------------------
    def realm_exists(self) -> bool:
        status, _ = self._request("GET", f"/admin/realms/{REALM}")
        return status == 200

    def create_realm(self, template: dict) -> None:
        status, body = self._request("POST", "/admin/realms", template)
        if status not in (201, 204):
            raise SystemExit(f"realm creation failed ({status}): {body}")

    # -- roles -------------------------------------------------------------
    def ensure_roles(self, names) -> None:
        status, existing = self._request("GET", f"/admin/realms/{REALM}/roles")
        have = {r["name"] for r in existing} if status == 200 else set()
        for name in names:
            if name in have:
                continue
            payload = {"name": name, "description": "Provisioned by deploy/keycloak/provision.py"}
            status, body = self._request(
                "POST", f"/admin/realms/{REALM}/roles", payload
            )
            if status not in (201, 204):
                raise SystemExit(f"could not create role {name!r} ({status}): {body}")
            print(f"    + role {name}")

    # -- clients -----------------------------------------------------------
    def find_client(self, client_id: str):
        status, body = self._request("GET", f"/admin/realms/{REALM}/clients")
        if status == 200 and isinstance(body, list):
            for c in body:
                if c.get("clientId") == client_id:
                    return c
        return None

    def ensure_service_client(self) -> str:
        """Ensure the worker's client exists with service accounts enabled, and
        that its secret is the configured one. Returns the client UUID."""
        found = self.find_client(SERVICE_CLIENT_ID)

        if found is None:
            payload = {
                "clientId": SERVICE_CLIENT_ID,
                "name": "VANTOR worker (machine identity)",
                "description": "Client-credentials identity for the RQ worker.",
                "enabled": True,
                "publicClient": False,
                "serviceAccountsEnabled": True,
                "standardFlowEnabled": False,
                "implicitFlowEnabled": False,
                "directAccessGrantsEnabled": False,
                "protocol": "openid-connect",
            }
            status, body = self._request("POST", f"/admin/realms/{REALM}/clients", payload)
            if status not in (201, 204):
                raise SystemExit(f"client creation failed ({status}): {body}")
            # 201 returns the representation including the id; re-read to be sure.
            found = self.find_client(SERVICE_CLIENT_ID)
            if not found:
                raise SystemExit("client created but could not be read back")
            print(f"    + client {SERVICE_CLIENT_ID}")
        else:
            if not found.get("serviceAccountsEnabled"):
                found["serviceAccountsEnabled"] = True
                found["publicClient"] = False
                self._request(
                    "PUT", f"/admin/realms/{REALM}/clients/{found['id']}", found
                )
                print(f"    * enabled service accounts on {SERVICE_CLIENT_ID}")

        # Always (re)assert the secret. This is what makes rotation work: the
        # value in .env is the truth, on every start.
        status, body = self._request(
            "PUT",
            f"/admin/realms/{REALM}/clients/{found['id']}/client-secret",
            {"type": "secret", "value": SERVICE_CLIENT_SECRET},
        )
        if status not in (204, 200):
            raise SystemExit(f"could not set the client secret ({status}): {body}")
        print(f"    * client secret for {SERVICE_CLIENT_ID} matches the environment")
        return found["id"]

    def ensure_web_client_redirects(self) -> None:
        """Make the browser client accept the origins this deployment uses.

        Without this, `AUTH_MODE=oidc` is a dead end: the sign-in screen
        redirects to Keycloak, Keycloak refuses the callback with "Invalid
        redirect uri", and the operator is left with a login that cannot finish
        and no clue that the realm file, not their config, is what pinned it to
        localhost.
        """
        for origin in WEB_ORIGINS:
            if origin.startswith("http://") and "localhost" not in origin and "127.0.0.1" not in origin:
                raise SystemExit(
                    f"WEB_ORIGINS contains plaintext {origin!r}. An identity provider will send "
                    "authorization codes over this connection; serve the web app over HTTPS or "
                    "leave it on localhost."
                )
        found = self.find_client(WEB_CLIENT_ID)
        if not found:
            raise SystemExit(
                f"client {WEB_CLIENT_ID} is not in realm {REALM}; the web app has no identity to "
                "redirect to")

        want_redirects = [f"{origin}/*" for origin in WEB_ORIGINS]
        have_redirects = list(found.get("redirectUris") or [])
        have_origins = list(found.get("webOrigins") or [])
        # Sign-out sends the browser back to the app origin, and Keycloak
        # refuses a post-logout URI the client has not registered. `WEB_ORIGINS`
        # fixed the login redirect but left this on localhost, so a real-domain
        # deployment could sign in and then not come back from sign-out.
        want_logout = " ".join(f"{origin}/*" for origin in WEB_ORIGINS)
        attributes = dict(found.get("attributes") or {})
        if (
            set(have_redirects) == set(want_redirects)
            and set(have_origins) == set(WEB_ORIGINS)
            and attributes.get("post.logout.redirect.uris") == want_logout
            and found.get("rootUrl") == WEB_ORIGINS[0]
        ):
            print(f"    * {WEB_CLIENT_ID} already redirects to {', '.join(WEB_ORIGINS)}")
            return

        found["redirectUris"] = want_redirects
        found["webOrigins"] = list(WEB_ORIGINS)
        found["rootUrl"] = WEB_ORIGINS[0]
        attributes["post.logout.redirect.uris"] = want_logout
        found["attributes"] = attributes
        # A public SPA client that never completes a login is worse than one
        # whose redirect list is being reconciled on every start.
        found["standardFlowEnabled"] = True
        found["publicClient"] = True
        status, body = self._request(
            "PUT", f"/admin/realms/{REALM}/clients/{found['id']}", found
        )
        if status not in (204, 200):
            raise SystemExit(f"could not set redirect URIs on {WEB_CLIENT_ID} ({status}): {body}")
        print(f"    * {WEB_CLIENT_ID} now redirects to {', '.join(WEB_ORIGINS)}")

    def ensure_service_account_roles(self) -> None:
        status, body = self._request(
            "GET", f"/admin/realms/{REALM}/clients/{SERVICE_CLIENT_ID}/service-account-user"
        )
        if status != 200 or not body:
            raise SystemExit(f"service account not found ({status}): {body}")
        user_id = body["id"]
        status, realm_roles = self._request("GET", f"/admin/realms/{REALM}/roles")
        wanted = {r["id"]: r for r in realm_roles if r["name"] in SERVICE_ACCOUNT_ROLES}
        if not wanted:
            raise SystemExit("no realm roles to grant; roles missing from the realm")
        self.reconcile_realm_roles(user_id, wanted)
        print(f"    * service account holds {', '.join(SERVICE_ACCOUNT_ROLES)}")

    def reconcile_realm_roles(self, user_id: str, wanted: dict[str, dict]) -> None:
        """Make the user's realm roles exactly `wanted`.

        Granting alone is not least privilege: a deployment upgraded from a
        version where the worker held administrative roles kept them forever,
        because nothing ever removed a mapping. The credential in the
        environment would still buy a fully administrative token.
        """
        status, current = self._request(
            "GET", f"/admin/realms/{REALM}/users/{user_id}/role-mappings/realm"
        )
        if status != 200:
            raise SystemExit(f"could not read realm role mappings ({status})")
        held = {r["id"]: r for r in (current or [])}
        stale = [r for rid, r in held.items() if rid not in wanted]
        missing = [r for rid, r in wanted.items() if rid not in held]
        if stale:
            self._request(
                "DELETE",
                f"/admin/realms/{REALM}/users/{user_id}/role-mappings/realm",
                stale,
            )
        if missing:
            self._request(
                "POST",
                f"/admin/realms/{REALM}/users/{user_id}/role-mappings/realm",
                missing,
            )

    def ensure_service_account_tenant(self) -> None:
        """Stamp the worker's tenant onto its service-account user.

        The API refuses a token that carries no tenant (`403 Token carries no
        tenant`), and the `tenant_id` claim is mapped from the *user attribute*
        of the same name. Nothing ever set that attribute on the service account,
        so the client-credentials token — the documented identity path — carried
        no tenant and every worker operation was refused with 403. The escape
        hatch (`SERVICE_API_TOKEN`, a token minted by hand) worked, which is why
        the defect survived: the scheduled jobs ran on the path nobody
        documents, and the documented path was never exercised end to end.

        `SERVICE_TENANT` is the tenant the worker acts on. One worker covers one
        tenant (B-18); a multi-tenant deployment runs one identity per tenant.
        """
        status, body = self._request(
            "GET", f"/admin/realms/{REALM}/clients/{SERVICE_CLIENT_ID}/service-account-user"
        )
        if status != 200 or not body:
            raise SystemExit(f"service account not found ({status}): {body}")
        user_id = body["id"]
        attributes = body.get("attributes") or {}
        if attributes.get("tenant_id") == [SERVICE_TENANT]:
            print(f"    * service account tenant is {SERVICE_TENANT}")
            return
        attributes["tenant_id"] = [SERVICE_TENANT]
        body["attributes"] = attributes
        status, resp = self._request(
            "PUT", f"/admin/realms/{REALM}/users/{user_id}", body
        )
        if status not in (204, 200):
            raise SystemExit(f"could not set the service account tenant ({status}): {resp}")
        print(f"    * service account tenant set to {SERVICE_TENANT}")

    # -- users -------------------------------------------------------------
    def find_user(self, username: str):
        status, body = self._request("GET", f"/admin/realms/{REALM}/users")
        if status == 200 and isinstance(body, list):
            for u in body:
                if u.get("username") == username:
                    return u
        return None

    def ensure_bootstrap_user(self, spec: dict) -> str | None:
        username = spec["username"]
        existing = self.find_user(username)

        credentials = [
            {
                "type": "password",
                "value": c["value"],
                "temporary": c.get("temporary", False),
            }
            for c in spec.get("credentials", [])
        ]
        if BOOTSTRAP_PASSWORD:
            # Temporary: the first sign-in must choose a new password, so the
            # deployment-time secret is not the long-lived credential.
            credentials = [
                {"type": "password", "value": BOOTSTRAP_PASSWORD, "temporary": True}
            ]
        if existing is None:
            payload = {
                "username": username,
                "enabled": True,
                "emailVerified": True,
                "email": spec.get("email", ""),
                "firstName": spec.get("firstName", ""),
                "lastName": spec.get("lastName", ""),
                "attributes": spec.get("attributes", {}),
                "credentials": credentials,
            }
            status, body = self._request("POST", f"/admin/realms/{REALM}/users", payload)
            if status not in (201, 204):
                raise SystemExit(f"user creation failed ({status}): {body}")
            print(f"    + user {username}")
            existing = self.find_user(username)
            if not existing:
                raise SystemExit(f"user {username} created but could not be read back")
        else:
            # Update the mutable fields so a template change is applied to the
            # existing user rather than only to newly created ones.
            for field in ("email", "firstName", "lastName"):
                if field in spec:
                    existing[field] = spec[field]
            existing["attributes"] = spec.get("attributes", existing.get("attributes", {}))
            self._request("PUT", f"/admin/realms/{REALM}/users/{existing['id']}", existing)

        if credentials:
            # Passwords are write-only, so this is the only way to assert one.
            # It is also what makes an existing user's password track .env
            # instead of drifting from it after a rotation.
            self._request(
                "PUT",
                f"/admin/realms/{REALM}/users/{existing['id']}/reset-password",
                {
                    "type": "password",
                    "value": credentials[0]["value"],
                    "temporary": credentials[0].get("temporary", False),
                },
            )
            print(f"    * password for {username} tracks the configuration")
        return existing["id"]

    def grant_realm_roles(self, user_id: str, role_names) -> None:
        status, realm_roles = self._request("GET", f"/admin/realms/{REALM}/roles")
        if status != 200:
            raise SystemExit(f"could not list roles ({status})")
        wanted = {r["id"]: r for r in realm_roles if r["name"] in set(role_names)}
        self.reconcile_realm_roles(user_id, wanted)
        print(f"    * {len(wanted)} realm roles granted")


def main() -> int:
    if not ADMIN_PASSWORD:
        print("error: KEYCLOAK_ADMIN_PASSWORD is not set", file=sys.stderr)
        return 2
    if not SERVICE_CLIENT_SECRET:
        print("error: SERVICE_CLIENT_SECRET is not set", file=sys.stderr)
        return 2

    template = json.loads(TEMPLATE.read_text(encoding="utf-8"))
    admin = Admin(BASE)
    admin.wait_ready()
    admin.login()

    if admin.realm_exists():
        print(f"==> realm {REALM} already exists; reconciling")
    else:
        print(f"==> creating realm {REALM}")
        # The service client's secret is set below, not in the payload: a realm
        # definition that carries a secret is a secret in a file in the repo.
        admin.create_realm(template)

    print("==> ensuring realm roles")
    admin.ensure_roles([r["name"] for r in template.get("roles", {}).get("realm", [])])

    print("==> ensuring the worker machine identity")
    admin.ensure_service_client()
    admin.ensure_service_account_roles()
    admin.ensure_service_account_tenant()

    print("==> ensuring the web client can redirect the browser back")
    admin.ensure_web_client_redirects()

    print("==> ensuring the bootstrap user")
    for user in template.get("users", []):
        user_id = admin.ensure_bootstrap_user(user)
        if user_id:
            admin.grant_realm_roles(user_id, user.get("realmRoles", []))

    print("==> provisioning complete")
    return 0


if __name__ == "__main__":
    sys.exit(main())
