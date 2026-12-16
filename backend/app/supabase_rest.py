"""Small server-only Supabase Auth/PostgREST adapter using the standard library."""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request
from uuid import UUID

from backend.app.private_http import private_opener


class SupabaseUnavailable(RuntimeError):
    """Supabase integration is disabled or unavailable."""

    def __init__(self, message: str, *, status_code: int = 503, code: str | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code


class InvalidAccessToken(RuntimeError):
    """The supplied user access token is invalid or expired."""


@dataclass(frozen=True)
class VerifiedUser:
    id: UUID
    email: str | None
    email_confirmed: bool


class SupabaseREST:
    def __init__(self) -> None:
        url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
        try:
            target = urlsplit(url)
            valid = target.scheme == "https" and target.hostname and not (
                target.username or target.password or target.path or target.query or target.fragment
            )
        except ValueError:
            valid = False
        self.url = url if valid else ""
        self.publishable_key = os.getenv("SUPABASE_PUBLISHABLE_KEY", "").strip()
        self.service_key = (
            os.getenv("SUPABASE_SECRET_KEY", "").strip() or os.getenv("SUPABASE_SERVICE_ROLE_KEY", "").strip()
        )
        self.opener = private_opener()

    @property
    def auth_configured(self) -> bool:
        return bool(self.url and self.publishable_key)

    @property
    def database_configured(self) -> bool:
        return bool(self.url and self.service_key)

    def _read(self, request: Request, *, max_bytes: int = 2_000_000) -> tuple[bytes, int]:
        try:
            with self.opener.open(request, timeout=8) as response:
                payload = response.read(max_bytes + 1)
                if len(payload) > max_bytes:
                    raise SupabaseUnavailable("Database response exceeded the allowed size.")
                return payload, response.status
        except HTTPError as error:
            body = error.read(4096)
            # Auth rejection is distinguished without echoing provider content.
            if request.full_url.endswith("/auth/v1/user") and error.code in (401, 403):
                raise InvalidAccessToken("Sign in again to continue.") from None
            message = "Supabase rejected a commercial request."
            code = None
            try:
                parsed = json.loads(body)
                provider_message = parsed.get("message")
                provider_code = parsed.get("code")
                if isinstance(provider_message, str) and provider_message.replace("_", "").isalnum():
                    code = provider_message[:80]
                elif isinstance(provider_code, str) and provider_code.isalnum():
                    code = provider_code[:20]
            except (json.JSONDecodeError, UnicodeDecodeError, AttributeError):
                pass
            raise SupabaseUnavailable(message, status_code=error.code, code=code) from None
        except (URLError, TimeoutError, OSError) as error:
            raise SupabaseUnavailable("Supabase could not be reached.") from error

    def verify_user(self, access_token: str, *, require_confirmed_email: bool = False) -> VerifiedUser:
        if not self.auth_configured:
            raise SupabaseUnavailable("Account services are not configured yet.")
        if len(access_token) > 8192 or not access_token.strip():
            raise InvalidAccessToken("Sign in again to continue.")
        request = Request(
            f"{self.url}/auth/v1/user",
            headers={
                "apikey": self.publishable_key,
                "Authorization": f"Bearer {access_token}",
                "Accept": "application/json",
            },
            method="GET",
        )
        payload, _ = self._read(request, max_bytes=64_000)
        try:
            user = json.loads(payload)
            user_id = UUID(str(user["id"]))
        except (json.JSONDecodeError, KeyError, TypeError, ValueError):
            raise InvalidAccessToken("Sign in again to continue.") from None
        confirmed = bool(user.get("email_confirmed_at") or (not require_confirmed_email and user.get("confirmed_at")))
        if os.getenv("REQUIRE_VERIFIED_EMAIL", "true").lower() == "true" and not confirmed:
            raise PermissionError("Verify your email address before using the paid workspace.")
        email = user.get("email")
        return VerifiedUser(user_id, email if isinstance(email, str) else None, confirmed)

    def user_rpc(self, access_token: str, function: str) -> Any:
        """Call an authenticated, RLS-scoped RPC without privileged credentials."""
        if not self.auth_configured:
            raise SupabaseUnavailable("Account services are not configured yet.")
        if function != "climoptix_entitlement":
            raise ValueError("Unsupported account RPC.")
        request = Request(f"{self.url}/rest/v1/rpc/{function}", data=b"{}", method="POST",
                          headers={"apikey": self.publishable_key, "Authorization": f"Bearer {access_token}",
                                   "Accept": "application/json", "Content-Type": "application/json"})
        payload, _ = self._read(request, max_bytes=16_000)
        try:
            return json.loads(payload)
        except (json.JSONDecodeError, UnicodeDecodeError):
            raise SupabaseUnavailable("Account access could not be verified.") from None

    def service_request(
        self,
        path: str,
        *,
        method: str = "GET",
        query: dict[str, str] | None = None,
        body: Any = None,
        prefer: str | None = None,
        max_bytes: int = 2_000_000,
    ) -> Any:
        if not self.database_configured:
            raise SupabaseUnavailable("Commercial database access is not configured yet.")
        if path.startswith("/") or ".." in path.split("/"):
            raise ValueError("Invalid Supabase resource path.")
        url = f"{self.url}/rest/v1/{path}"
        if query:
            url += "?" + urlencode(query)
        data = None if body is None else json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        headers = {
            "apikey": self.service_key,
            "Accept": "application/json",
        }
        # Modern secret keys are opaque API keys, not JWT bearer tokens.
        # Retain the legacy header for installations still using service_role JWTs.
        if not self.service_key.startswith("sb_secret_"):
            headers["Authorization"] = f"Bearer {self.service_key}"
        if data is not None:
            headers["Content-Type"] = "application/json"
        if prefer:
            headers["Prefer"] = prefer
        request = Request(url, data=data, headers=headers, method=method)
        payload, status = self._read(request, max_bytes=max_bytes)
        if status == 204 or not payload:
            return None
        try:
            return json.loads(payload)
        except (json.JSONDecodeError, UnicodeDecodeError):
            raise SupabaseUnavailable("Supabase returned an invalid response.") from None

    def rpc(self, function: str, parameters: dict[str, Any], *, max_bytes: int = 2_000_000) -> Any:
        if not function.replace("_", "").isalnum():
            raise ValueError("Invalid RPC name.")
        return self.service_request(f"rpc/{function}", method="POST", body=parameters, max_bytes=max_bytes)

    def select(self, table: str, query: dict[str, str], *, max_bytes: int = 2_000_000) -> Any:
        if not table.replace("_", "").isalnum():
            raise ValueError("Invalid table name.")
        return self.service_request(table, query=query, max_bytes=max_bytes)


def supabase_rest() -> SupabaseREST:
    return SupabaseREST()
