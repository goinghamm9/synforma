import * as React from "react";

/** The work context with its provenance: the two are set, stored and passed on together. */
export interface WorkContextInput {
  values: Record<string, string>;
  /** The entries a person wrote. Everything else is Synforma's suggestion. */
  personKeys: string[];
}

export interface WorkContextForm extends WorkContextInput {
  edit: (key: string, value: string) => void;
}

/**
 * The work context while a person edits it. An entry becomes theirs when they change it. Putting back what the form
 * showed takes that back: from a value that stands as Synforma suggested it nobody can tell that it was decided.
 */
export function useWorkContext(context: Record<string, string>, personKeys: readonly string[]): WorkContextForm {
  const [shown] = React.useState(context);
  const [values, setValues] = React.useState(context);
  const [before] = React.useState(personKeys);
  const [edited, setEdited] = React.useState<string[]>([]);
  const edit = React.useCallback(
    (key: string, value: string) => {
      setValues((c) => ({ ...c, [key]: value }));
      setEdited((keys) => [...keys.filter((k) => k !== key), ...(value === (shown[key] ?? "") ? [] : [key])]);
    },
    [shown],
  );
  return { values, personKeys: Array.from(new Set([...before, ...edited])), edit };
}

export const PERSON_ENTRY_NOTE = "What you write here yourself is used for the field of the same name. Where a form needs your judgment, Synforma asks about every other field no requirement covers.";
