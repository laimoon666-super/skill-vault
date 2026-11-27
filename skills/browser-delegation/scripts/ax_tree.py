"""AXTree semantic snapshot builder and password field redactor."""

NOISE_ROLES = frozenset({
    "none",
    "generic",
    "InlineTextBox",
    "LineBreak",
    "LayoutTable",
    "LayoutTableRow",
    "LayoutTableCell",
})

INTERACTIVE_ROLES = frozenset({
    "button",
    "link",
    "textbox",
    "searchbox",
    "combobox",
    "listbox",
    "option",
    "checkbox",
    "radio",
    "switch",
    "tab",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "slider",
    "spinbutton",
    "treeitem",
    "DocBackLink",
})

CONTEXT_ROLES = frozenset({
    "heading",
    "alert",
    "status",
    "dialog",
    "columnheader",
    "rowheader",
    "StaticText",
    "image",
})


def _ax_val(field):
    if isinstance(field, dict):
        return field.get("value")
    return field


def _props_dict(node):
    props = {}
    for item in node.get("properties") or []:
        if not isinstance(item, dict):
            continue
        name = item.get("name")
        if name:
            props[name] = _ax_val(item.get("value"))
    return props


def _truncate(text, limit=160):
    text = " ".join(str(text).split())
    if len(text) <= limit:
        return text
    return text[: limit - 1] + "…"


def _is_password_node(node, props, password_backend_ids):
    backend_id = node.get("backendDOMNodeId")
    if backend_id is not None and backend_id in password_backend_ids:
        return True
    if props.get("protected") is True:
        return True
    if str(props.get("inputType") or "").lower() == "password":
        return True
    return False


def build_snapshot(
    ax_nodes,
    *,
    password_backend_ids=None,
    interactive_only=False,
    max_nodes=400,
    start_ref=1,
    frame_id=None,
):
    """Convert CDP Accessibility.getFullAXTree nodes into a compact semantic tree.

    Returns (snapshot_text, ref_map) where ref_map maps "eN" -> metadata dict.
    """
    pwd_ids = set(password_backend_ids or ())
    by_id = {}
    child_ids_seen = set()

    for node in ax_nodes or []:
        if not isinstance(node, dict):
            continue
        nid = node.get("nodeId")
        if nid is not None:
            by_id[nid] = node
            for cid in node.get("childIds") or []:
                child_ids_seen.add(cid)

    roots = [
        node for node in (ax_nodes or [])
        if isinstance(node, dict)
        and node.get("nodeId") not in child_ids_seen
        and not node.get("parentId")
    ]
    if not roots and ax_nodes:
        roots = [ax_nodes[0]]

    lines = []
    ref_map = {}
    next_ref = start_ref
    truncated = False
    visited = set()

    def walk(node, depth, ancestor_names):
        nonlocal next_ref, truncated
        if truncated or not isinstance(node, dict):
            return
        nid = node.get("nodeId")
        if nid is not None:
            if nid in visited:
                return
            visited.add(nid)

        role = str(_ax_val(node.get("role")) or "")
        name = _ax_val(node.get("name"))
        name_str = _truncate(name) if name not in (None, "") else ""
        ignored = bool(node.get("ignored"))
        props = _props_dict(node)
        backend_id = node.get("backendDOMNodeId")
        is_pwd = _is_password_node(node, props, pwd_ids)

        raw_val = _ax_val(node.get("value"))
        if is_pwd:
            val_str = "[REDACTED]"
        elif raw_val not in (None, ""):
            val_str = _truncate(raw_val)
        else:
            val_str = None

        emitted = False
        if not ignored and role not in NOISE_ROLES:
            is_interactive = role in INTERACTIVE_ROLES
            is_context = (not interactive_only) and (role in CONTEXT_ROLES)

            if role == "StaticText":
                if not name_str or name_str in ancestor_names:
                    is_context = False

            if is_interactive or is_context:
                if len(lines) >= max_nodes:
                    truncated = True
                    return

                parts = []
                if is_interactive and backend_id is not None:
                    ref = f"e{next_ref}"
                    next_ref += 1
                    ref_map[ref] = {
                        "backendNodeId": backend_id,
                        "role": role,
                        "name": name_str,
                        "frameId": frame_id,
                    }
                    parts.append(f"[{ref}]")

                parts.append(role)
                if name_str:
                    parts.append(f'"{name_str}"')
                if val_str is not None:
                    parts.append(f'value="{val_str}"')

                for flag in ("checked", "selected", "expanded", "disabled", "required"):
                    if flag in props and props[flag] not in (None, False, "false"):
                        parts.append(f"{flag}={str(props[flag]).lower()}")

                if role == "heading" and props.get("level") is not None:
                    parts.append(f"level={props['level']}")

                indent = "  " * depth
                lines.append(f"{indent}{' '.join(parts)}")
                emitted = True
                if is_pwd:
                    return

        next_depth = depth + 1 if emitted else depth
        next_ancestors = ancestor_names | ({name_str} if name_str else set())
        for cid in node.get("childIds") or []:
            child = by_id.get(cid)
            if child is not None:
                walk(child, next_depth, next_ancestors)
                if truncated:
                    return

    for root in roots:
        walk(root, 0, set())

    if truncated:
        lines.append(f"... (truncated at {max_nodes} nodes)")

    return "\n".join(lines), ref_map
