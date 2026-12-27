import type { DOMNode } from "browser-pilot/cdp";
import type { Page } from "browser-pilot/core";
import { snapshotConflict } from "./snapshot-retry.ts";
import type { PageSnapshot } from "./types.ts";

const tags = new Set(["tr", "li", "article"]);
const roles = new Set(["row", "listitem", "article"]);

function attribute(node: DOMNode, name: string): string | undefined {
  const attributes = node.attributes ?? [];
  for (let i = 0; i < attributes.length; i += 2)
    if (attributes[i] === name) return attributes[i + 1];
  return undefined;
}

/** AX can flatten presentational tables. Read the DOM to establish actual membership. */
export async function captureTargetContainers(page: Page, snapshot: PageSnapshot): Promise<void> {
  const generation = page.documentGeneration;
  const bindings = page.exportRefMap();
  const refs = new Map(snapshot.interactiveElements.map(({ ref }) => [bindings[ref], ref]));
  const { root } = await page.cdpClient.send<{ root: DOMNode }>("DOM.getDocument", {
    depth: -1,
    pierce: true,
  });
  if (generation !== page.documentGeneration) throw snapshotConflict();

  const byRef = new Map<string, string[] | null>();
  function visit(node: DOMNode, outer: string[] | null) {
    const tag = node.localName;
    if (
      tag === "script" ||
      tag === "style" ||
      attribute(node, "hidden") !== undefined ||
      attribute(node, "aria-hidden") === "true"
    )
      return;
    const container =
      tags.has(tag) || roles.has(attribute(node, "role")?.split(/\s+/)[0] ?? "")
        ? [attribute(node, "aria-label") ?? ""]
        : outer;
    const ref = refs.get(node.backendNodeId);
    if (ref) byRef.set(ref, container);
    if (container && node.nodeType === 3) container.push(node.nodeValue);
    for (const child of node.children ?? []) visit(child, container);
    for (const shadow of node.shadowRoots ?? []) visit(shadow, container);
  }
  visit(root, null);
  const content = new Map<string[], string>();
  Object.defineProperty(snapshot, "targetContainers", {
    value: new Map(
      Array.from(byRef, ([ref, text]) => {
        if (!text) return [ref, null];
        let joined = content.get(text);
        if (joined === undefined) {
          joined = text.join(" ");
          content.set(text, joined);
        }
        return [ref, joined];
      }),
    ),
  });
}
