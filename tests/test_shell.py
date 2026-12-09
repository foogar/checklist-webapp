"""Shell, security header, PWA and auth-flow tests."""

from __future__ import annotations


def test_shell_has_versioned_assets_and_security_headers(client):
    response = client.get("/")

    assert response.status == 200
    assert "app.css?v=" in response.text
    assert "app.js?v=" in response.text
    assert response.headers["cache-control"] == "no-cache"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["x-frame-options"] == "DENY"
    assert response.headers["referrer-policy"] == "strict-origin-when-cross-origin"
    assert response.headers["x-dns-prefetch-control"] == "off"
    assert "default-src 'self'" in response.headers["content-security-policy"]
    assert (
        "require-trusted-types-for 'script'"
        in response.headers["content-security-policy"]
    )
    assert "strict-transport-security" not in response.headers


def test_header_name_is_the_account_button(client):
    shell = client.get("/").text
    # The signed-in header shows the user's name as the account control,
    # rather than a name next to a separate "Account" button.
    assert 'class="user-name link-button"' in shell
    assert 'data-action="account"' in shell
    assert ">Account</button>" not in shell


def test_pwa_shell_has_bottom_nav_overflow_menu_and_install_hint(client):
    shell = client.get("/").text
    assert 'id="tpl-bottom-nav"' in shell
    assert 'data-action="home"' in shell
    assert 'data-slot="more-wrap"' in shell
    assert 'data-action="more"' in shell
    assert 'id="install-hint"' in shell
    # Single-device logout now lives in the account dialog, not the header.
    assert 'action="/auth/logout"' in shell


def test_manifest_includes_a_maskable_icon(client):
    icons = client.get("/manifest.json").json()["icons"]
    assert any("maskable" in icon.get("purpose", "") for icon in icons)


def test_hsts_only_when_proxied_as_https(app_settings):
    from dataclasses import replace

    from asgi_client import TestClient
    from checklist.main import create_app

    # Forwarded headers are honoured only from a trusted proxy peer; the
    # test client connects from 127.0.0.1.
    settings = replace(app_settings, trusted_proxies=("127.0.0.1",))
    client = TestClient(create_app(settings))

    response = client.get("/", headers={"x-forwarded-proto": "https"})

    assert response.status == 200
    assert (
        response.headers["strict-transport-security"]
        == "max-age=31536000; includeSubDomains"
    )


def test_health_contract(client):
    response = client.get("/health")

    assert response.status == 200
    assert response.json() == {"status": "ok", "database": "ok"}


def test_html_and_api_errors_are_rendered_separately(client):
    page = client.get("/missing")
    assert page.status == 404
    assert page.headers["content-type"].startswith("text/html")
    assert "Not found" in page.text
    assert response_has_csp(page)

    api = client.get("/api/missing")
    assert api.status == 404
    assert api.headers["content-type"].startswith("application/json")
    assert api.json() == {"detail": "Not found"}
    assert api.headers["cache-control"] == "no-store"

    # HTML errors keep headers such as Allow, like the JSON branch does.
    method = client.post("/", json_body={})
    assert method.status == 405
    assert "GET" in method.headers.get("allow", "")


def response_has_csp(response) -> bool:
    return "content-security-policy" in response.headers


def test_pwa_assets_and_cache_rules(client):
    manifest = client.get("/manifest.json")
    assert manifest.status == 200
    assert manifest.headers["cache-control"] == "no-cache"
    assert manifest.json()["start_url"] == "/"

    worker = client.get("/sw.js")
    assert worker.status == 200
    assert worker.headers["service-worker-allowed"] == "/"
    assert worker.headers["cache-control"] == "no-cache"

    offline = client.get("/offline.html")
    assert offline.status == 200
    assert offline.headers["cache-control"] == "no-cache"

    robots = client.get("/robots.txt")
    assert robots.status == 200
    assert "Disallow: /" in robots.text


def test_static_assets_keep_long_lived_cache(client):
    response = client.get("/static/app.css")

    assert response.status == 200
    assert "max-age=86400" in response.headers["cache-control"]
    assert response.headers["etag"].startswith('"')


def test_shell_builds_sign_in_buttons_from_the_provider_list(client):
    shell = client.get("/").text
    script = client.get("/static/app.js").text

    assert 'data-slot="providers"' in shell
    assert '"/auth/providers"' in script
    assert 'id="dlg-account"' in shell
    assert 'action="/auth/logout-all"' in shell


def test_accounts_payload_unlink_guard_and_sign_out_everywhere(client):
    from kind_knight_framework import database
    from kind_knight_framework.auth.providers import OAuthIdentity

    client.get("/auth/dev-login?email=test@example.com")
    me = client.get("/api/me").json()
    uid = me["user"]["id"]

    database.link_account(
        uid,
        OAuthIdentity(
            provider="google",
            subject="google-test",
            email="test@example.com",
            email_verified=True,
        ),
    )

    me = client.get("/api/me").json()
    assert me["accounts"] == [
        {
            "provider": "google",
            "email": "test@example.com",
            "email_verified": True,
        }
    ]

    # The only linked method cannot be removed.
    assert client.post("/auth/unlink/google", data={"csrf": me["csrf"]}).status == 400

    logout_all = client.post("/auth/logout-all", data={"csrf": me["csrf"]})
    assert logout_all.status == 303
    assert client.get("/api/me").json()["user"] is None


def test_configured_providers_only_and_facebook_stays_disabled(client):
    providers = client.get("/auth/providers").json()["providers"]

    assert "google" in providers
    assert "github" in providers
    assert "facebook" not in providers
    assert client.get("/auth/facebook/login").status == 404


def test_login_redirects_to_google(client):
    login = client.get("/auth/login?next=/join/abc")
    assert login.status == 302
    assert login.location == "/auth/google/login?next=%2Fjoin%2Fabc"


def test_dev_login_session_and_logout(client):
    login = client.get("/auth/dev-login?email=Test@Example.com&next=/join/abc")
    assert login.status == 302
    assert login.location == "/join/abc"

    me = client.get("/api/me").json()
    assert me["user"]["email"] == "test@example.com"
    assert me["csrf"]

    logout = client.post("/auth/logout", data={"csrf": me["csrf"]})
    assert logout.status == 303
    assert client.get("/api/me").json()["user"] is None


def test_logout_rejects_a_bad_csrf_token(client):
    client.get("/auth/dev-login?email=test@example.com")

    response = client.post("/auth/logout", data={"csrf": "wrong"})

    assert response.status == 403
    assert client.get("/api/me").json()["user"]["email"] == "test@example.com"
