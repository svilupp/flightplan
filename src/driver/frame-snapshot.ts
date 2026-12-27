import type { AXNode } from "browser-pilot/cdp";
import type { Page } from "browser-pilot/core";
import type { PageSnapshot, SnapshotNode } from "./types.ts";

/** Assertions need the selected document's AX tree without publishing main-frame refs. */
export async function readFrameSnapshot(
  page: Page,
  frameId: string,
  roles?: string[],
): Promise<PageSnapshot> {
  const [{ nodes }, document] = await Promise.all([
    page.cdpClient.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", { frameId }),
    page.evaluate<{ url: string; title: string; text: string }>(
      "({ url: location.href, title: document.title, text: document.body?.innerText ?? '' })",
    ),
  ]);
  const visible = nodes.filter((node) => !node.ignored);
  const byId = new Map(visible.map((node) => [node.nodeId, node]));
  const roleFilter = new Set(roles?.map((role) => role.trim().toLowerCase()));
  const roleOf = (node: AXNode) => {
    const role = node.role?.value;
    return typeof role === "string" ? role.toLowerCase() : "generic";
  };
  function build(node: AXNode): SnapshotNode {
    const children = roleFilter.size
      ? undefined
      : node.childIds?.flatMap((id) => {
          const child = byId.get(id);
          return child ? [build(child)] : [];
        });
    const properties = Object.fromEntries(
      node.properties?.map(({ name, value }) => [name, value.value]) ?? [],
    );
    const checked = properties.checked;
    const value = node.value?.value;
    return {
      role: roleOf(node),
      name: typeof node.name?.value === "string" ? node.name.value : undefined,
      value:
        typeof value === "string" || typeof value === "number" || typeof value === "boolean"
          ? String(value)
          : undefined,
      children,
      disabled: typeof properties.disabled === "boolean" ? properties.disabled : undefined,
      checked:
        checked === true || checked === "true"
          ? true
          : checked === false || checked === "false"
            ? false
            : undefined,
      properties,
    };
  }
  return {
    ...document,
    timestamp: new Date().toISOString(),
    accessibilityTree: visible
      .filter((node) =>
        roleFilter.size ? roleFilter.has(roleOf(node)) : !node.parentId || !byId.has(node.parentId),
      )
      .map(build),
    interactiveElements: [],
  };
}
