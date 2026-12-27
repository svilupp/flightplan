import type {
  InteractiveElement,
  PageSnapshot,
  SnapshotNode,
  SnapshotOpts,
} from "../driver/index.ts";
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

const qualifierWords =
  "in|inside|for|on|of|at|with|within|from|to|next|near|under|above|below|after|before";
const rolePhrase = new RegExp(
  `(?:^| )(${Object.keys(roles).join("|")})(?=$| (?:${qualifierWords}) )`,
  "g",
);
const locationWord = /^(?:in|inside|on|at|within|next|near|under|above|below|after|before)$/;
const containers = new Set(["row", "layouttablerow", "listitem", "article"]);

function tokens(value: string): string[] {
  return value.normalize("NFKC").match(/[\p{L}\p{M}\p{N}]+|[\p{S}#]+|-(?![\p{L}\p{M}])/gu) ?? [];
}

function words(value: string): string[] {
  return tokens(value.toLowerCase());
}

/** Proper names after "for" or "of" pick the record. Generic nouns only describe it. */
function subjectNames([first, ...rest]: string[]): string[] {
  if (first !== "for" && first !== "of") return [];
  const end = rest.findIndex((word) => locationWord.test(word));
  return rest
    .slice(0, end < 0 ? undefined : end)
    .filter((word) => /^\p{Lu}/u.test(word))
    .flatMap(words);
}

function withoutArticle(name: string): string {
  return name.replace(/^(?:a|an|the) /, "");
}

function nameOf(value: string): string {
  return withoutArticle(words(value).join(" "));
}

function testIdName(value: string): string {
  return nameOf(value).replace(/\bbtn\b/g, "button");
}

function decodeUrl(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

/** Each control reads only the words of its nearest row, list item or article. */
function containerWords(tree: readonly SnapshotNode[]): Map<string, Set<string>> {
  const byRef = new Map<string, Set<string>>();
  function visit(node: SnapshotNode, outer?: Set<string>) {
    const container = containers.has(node.role) ? new Set<string>() : outer;
    if (container) {
      for (const word of words(node.name ?? "")) container.add(word);
      if (node.ref) byRef.set(node.ref, container);
    }
    for (const child of node.children ?? []) visit(child, container);
  }
  for (const node of tree) visit(node);
  return byRef;
}

function describeName(target: string | undefined) {
  const fullName = nameOf(target ?? "");
  const phrase = [...fullName.matchAll(rolePhrase)].at(-1);
  const name = phrase ? fullName.slice(0, phrase.index) : fullName;
  const role = phrase?.[1];
  const expectedRoles = role ? roles[role] : undefined;
  const testId = testIdName(phrase ? fullName.slice(0, phrase.index + phrase[0].length) : fullName);
  const suffix = phrase ? fullName.slice(phrase.index + phrase[0].length).trim() : "";
  const suffixWords = words(suffix);
  const identifiers = suffixWords.filter((word) => /\p{N}/u.test(word));
  const subjectWords = suffixWords.length
    ? subjectNames(tokens(target ?? "").slice(-suffixWords.length))
    : [];
  return { fullName, name, expectedRoles, testId, identifiers, subjectWords };
}

export function targetSnapshotOptions(target: string | undefined): SnapshotOpts {
  const { identifiers, subjectWords } = describeName(target);
  return {
    attributes: true,
    ...(identifiers.length || subjectWords.length ? { targetContainers: true } : {}),
  };
}

/** Native ranker scores are for model handoff. Only literal, unambiguous matches authorize input. */
export function matchTarget(
  target: string | undefined,
  action: BatchActionVerb,
  snapshot: PageSnapshot,
) {
  const { fullName, name, expectedRoles, testId, identifiers, subjectWords } = describeName(target);
  const containerQualifiers = [...identifiers, ...subjectWords];
  const fieldRoles =
    action === "fill" ? textFields : action === "select" ? selectionFields : undefined;

  function roleFits(value: string) {
    return fieldRoles ? fieldRoles.includes(value) : isInteractiveRole(value);
  }

  let localWords: Map<string, Set<string>> | undefined;
  let pageWords: Set<string> | undefined;
  const wordsByContainer = new Map<string, Set<string>>();
  function matchesContext(element: InteractiveElement): boolean {
    if (!containerQualifiers.length) return true;
    if (snapshot.targetContainers) {
      const text = snapshot.targetContainers.get(element.ref);
      if (text === undefined) return false;
      if (text !== null) {
        let local = wordsByContainer.get(text);
        if (!local) {
          local = new Set(words(text));
          wordsByContainer.set(text, local);
        }
        return containerQualifiers.every((word) => local.has(word));
      }
    } else {
      localWords ??= containerWords(snapshot.accessibilityTree);
      const local = localWords.get(element.ref);
      if (local) return containerQualifiers.every((word) => local.has(word));
    }
    if (!identifiers.length) return true;
    // Browser Pilot renders page text lazily. A qualifier inside a container never needs it.
    pageWords ??= new Set([
      ...words(decodeUrl(snapshot.url)),
      ...words(snapshot.text.replace(/(?:^|\s)ref:e\d+(?=\s|$)/gi, " ")),
    ]);
    return identifiers.every((word) => pageWords?.has(word));
  }

  const eligible = fullName
    ? snapshot.interactiveElements.filter((element) => roleFits(element.role.toLowerCase()))
    : [];
  const named = eligible.map((element) => {
    const attrs = element.attributes;
    return {
      element,
      names: [
        element.name,
        attrs?.["aria-label"],
        fields.includes(element.role.toLowerCase()) ? attrs?.name : undefined,
      ].map((value) => nameOf(value ?? "")),
      testIds: [attrs?.["data-testid"], attrs?.["data-test"], attrs?.["data-qa"]].map((value) =>
        testIdName(value ?? ""),
      ),
    };
  });
  const whole = named.filter(
    ({ element, names }) => names.includes(fullName) && matchesContext(element),
  );
  const byRole = expectedRoles
    ? named.filter(({ element }) => expectedRoles.includes(element.role.toLowerCase()))
    : named;
  const exact = whole.length
    ? whole
    : byRole.filter(
        ({ element, names, testIds }) =>
          ((name !== "" && names.includes(name)) || testIds.includes(testId)) &&
          matchesContext(element),
      );
  const required = name.split(" ");
  const matches =
    exact.length || !fieldRoles || !name
      ? exact
      : byRole.filter(
          ({ element, names }) =>
            names.some((value) => {
              const candidate = new Set(value.split(" "));
              return required.every((word) => candidate.has(word));
            }) && matchesContext(element),
        );

  return {
    matches: matches.map(({ element }) => element),
    matchesContext,
    matchesRoleName(role: string, label: string, element: InteractiveElement): boolean {
      const actualRole = role.toLowerCase();
      const labelName = nameOf(label);
      return (
        labelName !== "" &&
        actualRole === element.role.toLowerCase() &&
        roleFits(actualRole) &&
        (labelName === fullName ||
          (labelName === name &&
            (expectedRoles === undefined || expectedRoles.includes(actualRole)))) &&
        matchesContext(element)
      );
    },
  };
}
