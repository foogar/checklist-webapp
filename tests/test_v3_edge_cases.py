"""Edge cases carried over from the v2 suite: validation, invites, roles, reset."""

from __future__ import annotations

from urllib.parse import urlsplit


def login(client, email="owner@example.com"):
    client.get(f"/auth/dev-login?email={email}")
    return {"x-csrf-token": client.get("/api/me").json()["csrf"]}


def make_list(client, headers, **body):
    response = client.post(
        "/api/lists", json_body={"title": "List", **body}, headers=headers
    )
    assert response.status == 201
    return response.json()


def add_task(client, list_id, title, headers):
    response = client.post(
        f"/api/lists/{list_id}/tasks",
        json_body={"title": title},
        headers=headers,
    )
    assert response.status == 201
    return response.json()["task"]


def token_from(url):
    return urlsplit(url).path.rsplit("/", 1)[-1]


def test_validation_rejects_bad_input(client):
    headers = login(client)

    assert (
        client.post("/api/lists", json_body={"title": ""}, headers=headers).status
        == 422
    )
    assert (
        client.post("/api/lists", json_body={"title": "x" * 201}, headers=headers).status
        == 422
    )
    assert (
        client.post(
            "/api/lists",
            json_body={"title": "x", "is_resettable": "yes"},
            headers=headers,
        ).status
        == 422
    )

    created = make_list(client, headers)
    assert (
        client.patch(
            f"/api/lists/{created['id']}", json_body={}, headers=headers
        ).status
        == 422
    )

    first = add_task(client, created["id"], "One", headers)
    assert (
        client.post(
            f"/api/lists/{created['id']}/reorder",
            json_body={"task_ids": [first["id"], first["id"]]},
            headers=headers,
        ).status
        == 422
    )
    assert (
        client.post(
            f"/api/lists/{created['id']}/bulk",
            json_body={"action": "delete", "task_ids": [first["id"], first["id"]]},
            headers=headers,
        ).status
        == 422
    )
    assert (
        client.post(
            f"/api/lists/{created['id']}/tasks",
            json_body={"title": "Bad category", "category": "x" * 41},
            headers=headers,
        ).status
        == 422
    )


def test_invite_max_uses_and_revocation(app_settings):
    from asgi_client import TestClient
    from checklist.main import create_app

    app = create_app(app_settings)
    owner = TestClient(app)
    first_guest = TestClient(app)
    second_guest = TestClient(app)
    third_guest = TestClient(app)
    owner_headers = login(owner)
    for guest, email in (
        (first_guest, "one@example.com"),
        (second_guest, "two@example.com"),
        (third_guest, "three@example.com"),
    ):
        login(guest, email)

    created = make_list(owner, owner_headers, title="Shared")
    invite = owner.post(
        f"/api/lists/{created['id']}/invite-links",
        json_body={"max_uses": 1},
        headers=owner_headers,
    ).json()
    token = token_from(invite["url"])

    assert first_guest.get(f"/join/{token}").status == 303
    assert second_guest.get(f"/join/{token}").status == 410

    revoked = owner.post(
        f"/api/lists/{created['id']}/invite-links",
        json_body={"max_uses": 1},
        headers=owner_headers,
    ).json()
    assert (
        owner.delete(
            f"/api/lists/{created['id']}/invite-links/{revoked['id']}",
            headers=owner_headers,
        ).status
        == 204
    )
    assert third_guest.get(f"/join/{token_from(revoked['url'])}").status == 410


def test_member_role_change_and_unblock(app_settings):
    from asgi_client import TestClient
    from checklist.main import create_app

    app = create_app(app_settings)
    owner = TestClient(app)
    guest = TestClient(app)
    owner_headers = login(owner)
    guest_headers = login(guest, "guest@example.com")

    created = make_list(owner, owner_headers, title="Shared")
    invite = owner.post(
        f"/api/lists/{created['id']}/invite-links",
        json_body={"role": "editor"},
        headers=owner_headers,
    ).json()
    assert guest.get(f"/join/{token_from(invite['url'])}").status == 303

    members = owner.get(f"/api/lists/{created['id']}/state").json()["members"]
    guest_id = next(m["user_id"] for m in members if m["role"] != "owner")

    changed = owner.patch(
        f"/api/lists/{created['id']}/members/{guest_id}",
        json_body={"role": "viewer"},
        headers=owner_headers,
    )
    assert changed.status == 200
    assert (
        guest.post(
            f"/api/lists/{created['id']}/tasks",
            json_body={"title": "Nope"},
            headers=guest_headers,
        ).status
        == 403
    )

    assert (
        owner.delete(
            f"/api/lists/{created['id']}/members/{guest_id}",
            headers=owner_headers,
        ).status
        == 204
    )
    state = owner.get(f"/api/lists/{created['id']}/state").json()
    assert [row["user_id"] for row in state["blocks"]] == [guest_id]

    assert (
        owner.delete(
            f"/api/lists/{created['id']}/blocks/{guest_id}",
            headers=owner_headers,
        ).status
        == 204
    )
    fresh = owner.post(
        f"/api/lists/{created['id']}/invite-links",
        json_body={"role": "editor"},
        headers=owner_headers,
    ).json()
    assert guest.get(f"/join/{token_from(fresh['url'])}").status == 303


def test_due_reset_is_applied_on_state_read(client):
    from kind_knight_framework import database

    headers = login(client)
    created = make_list(client, headers, title="Daily", is_resettable=True)
    task = add_task(client, created["id"], "Water plants", headers)
    client.patch(
        f"/api/tasks/{task['id']}",
        json_body={"status": "completed"},
        headers=headers,
    )

    with database.connection() as conn:
        conn.execute(
            "UPDATE lists SET next_reset_at = ? WHERE id = ?",
            ("2000-01-01T00:00:00Z", created["id"]),
        )

    state = client.get(f"/api/lists/{created['id']}/state").json()
    assert state["tasks"][0]["status"] == "pending"
