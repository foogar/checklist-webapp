"""Core lists, tasks, bulk, reset and sharing behaviour in v3."""

from __future__ import annotations

from urllib.parse import urlsplit

import pytest


def login(client, email="owner@example.com"):
    client.get(f"/auth/dev-login?email={email}")
    me = client.get("/api/me").json()
    assert me["user"]["email"] == email
    return {"x-csrf-token": me["csrf"]}


def add_task(client, list_id, title, headers=None, category=None):
    body = {"title": title}
    if category is not None:
        body["category"] = category
    response = client.post(
        f"/api/lists/{list_id}/tasks",
        json_body=body,
        headers=headers or login(client),
    )
    assert response.status == 201
    return response.json()["task"]


def test_anonymous_access_is_rejected(client):
    assert client.get("/api/missing").status == 404
    assert client.get("/api/lists").status == 401
    assert client.post("/api/lists", json_body={"title": "x"}).status == 401


def test_list_crud(client):
    headers = login(client)
    created = client.post(
        "/api/lists", json_body={"title": "Chores"}, headers=headers
    ).json()

    listing = client.get("/api/lists").json()["lists"]
    assert [row["title"] for row in listing] == ["Chores"]
    assert listing[0]["role"] == "owner"

    single = client.get(f"/api/lists/{created['id']}").json()
    assert single["title"] == "Chores"

    renamed = client.patch(
        f"/api/lists/{created['id']}",
        json_body={"title": "Housework"},
        headers=headers,
    )
    assert renamed.status == 200
    assert renamed.json()["title"] == "Housework"

    assert client.delete(f"/api/lists/{created['id']}", headers=headers).status == 204
    assert client.get("/api/lists").json()["lists"] == []


def test_task_create_complete_delete_restore(client):
    headers = login(client)
    created = client.post(
        "/api/lists", json_body={"title": "Shopping"}, headers=headers
    ).json()
    task = add_task(client, created["id"], "Milk", headers=headers)

    tasks = client.get(f"/api/lists/{created['id']}/tasks").json()["tasks"]
    assert [row["title"] for row in tasks] == ["Milk"]

    completed = client.patch(
        f"/api/tasks/{task['id']}",
        json_body={"status": "completed"},
        headers=headers,
    )
    assert completed.status == 200
    assert completed.json()["task"]["status"] == "completed"

    deleted = client.delete(f"/api/tasks/{task['id']}", headers=headers)
    assert deleted.status == 200
    assert client.get(f"/api/lists/{created['id']}/tasks").json()["tasks"] == []

    restored = client.post(f"/api/tasks/{task['id']}/restore", headers=headers)
    assert restored.status == 200
    assert restored.json()["task"]["title"] == "Milk"


def test_categories_bulk_and_idempotency(client):
    headers = login(client)
    created = client.post(
        "/api/lists", json_body={"title": "Shopping"}, headers=headers
    ).json()
    first = add_task(client, created["id"], "Milk", headers=headers)
    second = add_task(client, created["id"], "Cheese", headers=headers)

    categories = client.post(
        f"/api/lists/{created['id']}/bulk",
        json_body={
            "action": "category",
            "task_ids": [first["id"], second["id"]],
            "category": "Dairy",
        },
        headers=headers,
    )
    assert categories.status == 200

    tasks = client.get(f"/api/lists/{created['id']}/tasks").json()["tasks"]
    assert {row["category"] for row in tasks} == {"Dairy"}

    completed = client.post(
        f"/api/lists/{created['id']}/bulk",
        json_body={
            "action": "status",
            "task_ids": [row["id"] for row in tasks],
            "status": "completed",
        },
        headers=headers,
    )
    assert completed.status == 200
    tasks = client.get(f"/api/lists/{created['id']}/tasks").json()["tasks"]
    assert {row["status"] for row in tasks} == {"completed"}


def test_idempotent_task_create_replays(client):
    headers = login(client)
    created = client.post(
        "/api/lists", json_body={"title": "Shopping"}, headers=headers
    ).json()
    idem = {**headers, "idempotency-key": "offline-key-123"}

    first = client.post(
        f"/api/lists/{created['id']}/tasks",
        json_body={"title": "Milk"},
        headers=idem,
    )
    second = client.post(
        f"/api/lists/{created['id']}/tasks",
        json_body={"title": "Milk"},
        headers=idem,
    )

    assert first.status == 201
    assert second.status == 201
    assert second.headers.get("idempotent-replay") == "true"
    assert first.json()["task"]["id"] == second.json()["task"]["id"]
    assert len(client.get(f"/api/lists/{created['id']}/tasks").json()["tasks"]) == 1


def test_state_version_and_304(client):
    headers = login(client)
    created = client.post(
        "/api/lists", json_body={"title": "Chores"}, headers=headers
    ).json()
    add_task(client, created["id"], "Milk", headers=headers)

    state = client.get(f"/api/lists/{created['id']}/state").json()
    assert state["list"]["title"] == "Chores"
    assert [task["title"] for task in state["tasks"]] == ["Milk"]
    for key in ("members", "activity", "presence", "server_time"):
        assert key in state

    same = client.get(
        f"/api/lists/{created['id']}/state?since={state['version']}"
    )
    assert same.status == 304
    assert same.headers["etag"] == f'W/\"{state["version"]}\"'


def test_reset_and_export_import(client):
    headers = login(client)
    created = client.post(
        "/api/lists",
        json_body={"title": "Daily", "is_resettable": True},
        headers=headers,
    ).json()
    task = add_task(client, created["id"], "Water plants", headers=headers)
    client.patch(
        f"/api/tasks/{task['id']}",
        json_body={"status": "completed"},
        headers=headers,
    )

    reset = client.post(f"/api/lists/{created['id']}/reset", headers=headers)
    assert reset.status == 200
    assert reset.json()["tasks"][0]["status"] == "pending"

    exported = client.get(f"/api/lists/{created['id']}/export")
    assert exported.status == 200
    payload = exported.json()
    assert payload["format"] == "checklist-v2"
    assert payload["list"]["title"] == "Daily"

    imported = client.post("/api/import", json_body=payload, headers=headers)
    assert imported.status == 201
    assert imported.json()["imported"] == 1


def test_sharing_invite_and_removal(app_settings):
    from asgi_client import TestClient
    from checklist.main import create_app

    app = create_app(app_settings)
    owner = TestClient(app)
    guest = TestClient(app)
    owner_headers = login(owner, "owner@example.com")
    guest_headers = login(guest, "guest@example.com")

    created = owner.post(
        "/api/lists", json_body={"title": "Shared"}, headers=owner_headers
    ).json()
    invite = owner.post(
        f"/api/lists/{created['id']}/invite-links",
        json_body={"role": "editor", "max_uses": 1},
        headers=owner_headers,
    )
    assert invite.status == 201
    token = urlsplit(invite.json()["url"]).path.rsplit("/", 1)[-1]

    joined = guest.get(f"/join/{token}")
    assert joined.status == 303
    assert joined.location == f"/#/list/{created['id']}"

    listing = guest.get("/api/lists").json()["lists"]
    assert listing[0]["role"] == "editor"
    assert guest.get(f"/api/lists/{created['id']}/state").status == 200
    add_task(guest, created["id"], "Guest item", headers=guest_headers)

    members = owner.get(f"/api/lists/{created['id']}/state").json()["members"]
    guest_id = next(member["user_id"] for member in members if member["role"] != "owner")
    removed = owner.delete(
        f"/api/lists/{created['id']}/members/{guest_id}", headers=owner_headers
    )
    assert removed.status == 204
    assert guest.get(f"/api/lists/{created['id']}").status == 404

    blocked = guest.get(f"/join/{token}")
    assert blocked.status == 403


def test_reorder_changes_task_order(client):
    headers = login(client)
    created = client.post(
        "/api/lists", json_body={"title": "Order"}, headers=headers
    ).json()
    tasks = [
        add_task(client, created["id"], title, headers=headers)
        for title in ("One", "Two", "Three")
    ]

    reordered = client.post(
        f"/api/lists/{created['id']}/reorder",
        json_body={"task_ids": [task["id"] for task in reversed(tasks)]},
        headers=headers,
    )
    assert reordered.status == 200

    order = client.get(f"/api/lists/{created['id']}/tasks").json()["tasks"]
    assert [task["title"] for task in order] == ["Three", "Two", "One"]


def test_viewer_role_is_read_only(app_settings):
    from asgi_client import TestClient
    from checklist.main import create_app

    app = create_app(app_settings)
    owner = TestClient(app)
    guest = TestClient(app)
    owner_headers = login(owner, "owner@example.com")
    guest_headers = login(guest, "guest@example.com")

    created = owner.post(
        "/api/lists", json_body={"title": "View only"}, headers=owner_headers
    ).json()
    invite = owner.post(
        f"/api/lists/{created['id']}/invite-links",
        json_body={"role": "viewer"},
        headers=owner_headers,
    ).json()
    token = urlsplit(invite["url"]).path.rsplit("/", 1)[-1]
    assert guest.get(f"/join/{token}").status == 303

    assert guest.get(f"/api/lists/{created['id']}/tasks").status == 200
    blocked = guest.post(
        f"/api/lists/{created['id']}/tasks",
        json_body={"title": "Not allowed"},
        headers=guest_headers,
    )
    assert blocked.status == 403


def test_non_member_cannot_read_a_list(app_settings):
    from asgi_client import TestClient
    from checklist.main import create_app

    app = create_app(app_settings)
    owner = TestClient(app)
    stranger = TestClient(app)
    owner_headers = login(owner, "owner@example.com")
    stranger_headers = login(stranger, "stranger@example.com")

    created = owner.post(
        "/api/lists", json_body={"title": "Private"}, headers=owner_headers
    ).json()

    assert stranger.get(f"/api/lists/{created['id']}").status == 404
    assert stranger.get(f"/api/lists/{created['id']}/state").status == 404
    assert (
        stranger.post(
            f"/api/lists/{created['id']}/tasks",
            json_body={"title": "Nope"},
            headers=stranger_headers,
        ).status
        == 404
    )
