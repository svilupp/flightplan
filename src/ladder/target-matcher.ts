import type { InteractiveElement, PageSnapshot, SnapshotNode } from "../driver/index.ts";
import { isInteractiveRole } from "./fuzzy.ts";
import type { BatchActionVerb } from "./types.ts";

const textFields = ["textbox", "searchbox", "spinbutton", "combobox"];
const selectionFields = ["combobox", "listbox"];
const fields = [...textFields, "listbox"];
const actions = ["button", "link", "menuitem"];

const roles: Record<string, readonly string[]> = {
  "call to action": actions,
  "text input": textFields,
  "text field": textFields,
  "input field": textFields,
  "text box": textFields,
  "drop down": selectionFields,
  "combo box": selectionFields,
  "list box": ["listbox"],
  "radio button": ["radio"],
  "check box": ["checkbox"],
  "menu item": ["menuitem", "menuitemcheckbox", "menuitemradio"],
  action: actions,
  button: ["button"],
  link: ["link"],
  tab: ["tab"],
  icon: actions,
  cta: actions,
  field: fields,
  input: textFields,
  textbox: textFields,
  dropdown: selectionFields,
  select: selectionFields,
  combobox: selectionFields,
  listbox: ["listbox"],
  checkbox: ["checkbox"],
  radio: ["radio"],
  switch: ["switch"],
  toggle: ["switch", "checkbox", "button"],
  option: ["option"],
  slider: ["slider"],
  iframe: ["iframe"],
};

const rolePhrase = new RegExp(
  `(?:^| )(${Object.keys(roles).join("|")})(?=$| (?:in|inside|for|on|of|at|with|within|from|to|next|near|under|above|below|after|before) )`,
);

function words(value: string): string[] {
  return (
    value
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  );
}

function nameOf(value: string): string {
  return words(value)
    .join(" ")
    .replace(/^(?:a|an|the)(?: |$)/, "");
}

function decodeUrl(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

/** Map each node in a table row to the words of that row (without snapshot ref labels). */
function rowWords(
  tree: readonly SnapshotNode[],
  refs: ReadonlySet<string>,
): Map<string, Set<string>> {
  const rows = new Map<string, Set<string>>();
  function visit(node: SnapshotNode, parentRow?: Set<string>) {
    const row = node.role === "row" ? new Set<string>() : parentRow;
    if (row) {
      for (const word of words(node.name ?? "")) row.add(word);
      if (node.ref && refs.has(node.ref)) rows.set(node.ref, row);
    }
    for (const child of node.children ?? []) visit(child, row);
  }
  for (const node of tree) visit(node);
  return rows;
}

/**
 * Resolve the author's literal name against the already captured page. Native ranker scores are
 * for model handoff. They cannot authorize input or break a tie between two matching controls.
 */
export function matchTarget(
  target: string | undefined,
  action: BatchActionVerb,
  snapshot: PageSnapshot,
) {
  const normalized = nameOf(target ?? "");
  const phrase = rolePhrase.exec(normalized);
  const name = phrase ? normalized.slice(0, phrase.index) : normalized;
  const expectedRoles = phrase?.[1] ? roles[phrase[1]] : undefined;
  const identifiers = phrase
    ? normalized
        .slice(phrase.index + phrase[0].length)
        .trim()
        .split(" ")
        .filter((word) => /\p{N}/u.test(word))
    : [];
  const nameWords = name.split(" ");
  const fieldRoles =
    action === "fill" ? textFields : action === "select" ? selectionFields : undefined;

  function roleFits(role: string): boolean {
    return (
      (fieldRoles ? fieldRoles.includes(role) : isInteractiveRole(role)) &&
      (expectedRoles === undefined || expectedRoles.includes(role))
    );
  }

  function elementNames(element: InteractiveElement): string[] {
    const attrs = element.attributes;
    return [
      element.name,
      attrs?.["aria-label"],
      attrs?.["data-testid"],
      attrs?.["data-test"],
      attrs?.["data-qa"],
    ].map((value) => nameOf(value ?? ""));
  }

  const eligible = name
    ? snapshot.interactiveElements.filter((el) => roleFits(el.role.toLowerCase()))
    : [];
  const named = eligible.map((element) => ({ element, names: elementNames(element) }));

  // The snapshot's page text is lazy in Browser Pilot. Only read it for an identifier check.
  let text: Set<string> | undefined;
  let rows: Map<string, Set<string>> | undefined;
  const hasIdentifiers = (element: InteractiveElement): boolean => {
    if (identifiers.length === 0) return true;
    rows ??= rowWords(snapshot.accessibilityTree, new Set(eligible.map((el) => el.ref)));
    const row = rows.get(element.ref);
    if (row && identifiers.every((id) => row.has(id))) return true;
    const pageWords =
      text ??
      new Set([
        ...words(decodeUrl(snapshot.url)),
        ...words(snapshot.text.replace(/(?:^|\s)ref:e\d+(?=\s|$)/gi, " ")),
      ]);
    text = pageWords;
    return identifiers.every((id) => pageWords.has(id));
  };

  const exact = named.filter(
    ({ element, names }) => names.includes(name) && hasIdentifiers(element),
  );
  const matches =
    exact.length || !fieldRoles
      ? exact
      : named.filter(
          ({ element, names }) =>
            names.some((value) => {
              const candidate = new Set(value.split(" "));
              return nameWords.every((word) => candidate.has(word));
            }) && hasIdentifiers(element),
        );
  return {
    matches: matches.map(({ element }) => element),
    matchesRoleName(role: string, label: string, element: InteractiveElement): boolean {
      return (
        name !== "" &&
        role.toLowerCase() === element.role.toLowerCase() &&
        roleFits(role.toLowerCase()) &&
        nameOf(label) === name &&
        hasIdentifiers(element)
      );
    },
  };
}
