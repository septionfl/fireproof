// A test changes one thing in a raw StructureDefinition and normalizes it again, so
// the changed definition reaches the engine the way an imported one does.
export type RawElement = Record<string, unknown>;
export type RawDefinition = Record<string, unknown> & { snapshot: { element: RawElement[] } };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function constraintsOf(element: RawElement): unknown[] {
  const constraints: unknown[] = Array.isArray(element.constraint) ? element.constraint : [];
  return constraints;
}

function withChangedElements(definition: RawDefinition, change: (element: RawElement) => RawElement): RawDefinition {
  return { ...definition, snapshot: { ...definition.snapshot, element: definition.snapshot.element.map(change) } };
}

export function withoutElement(definition: RawDefinition, elementId: string): RawDefinition {
  return {
    ...definition,
    snapshot: { ...definition.snapshot, element: definition.snapshot.element.filter((element) => element.id !== elementId) },
  };
}

export function withElementFields(definition: RawDefinition, elementId: string, fields: RawElement): RawDefinition {
  return withChangedElements(definition, (element) => (element.id === elementId ? { ...element, ...fields } : element));
}

export function withAddedConstraint(definition: RawDefinition, elementId: string, constraint: RawElement): RawDefinition {
  return withChangedElements(definition, (element) =>
    element.id === elementId ? { ...element, constraint: [...constraintsOf(element), constraint] } : element,
  );
}

// One element gets the constraint that another element has, unchanged, and that element keeps it.
// When the constraint is not there, nothing is added.
export function withConstraintCopied(definition: RawDefinition, key: string, fromElementId: string, toElementId: string): RawDefinition {
  const copied = definition.snapshot.element
    .filter((element) => element.id === fromElementId)
    .flatMap((element) => constraintsOf(element))
    .filter((constraint) => isRecord(constraint) && constraint.key === key);
  return withChangedElements(definition, (element) =>
    element.id === toElementId ? { ...element, constraint: [...constraintsOf(element), ...copied] } : element,
  );
}

export function withChangedConstraint(
  definition: RawDefinition,
  key: string,
  change: (constraint: RawElement) => RawElement,
): RawDefinition {
  return withChangedElements(definition, (element) => {
    const constraints = constraintsOf(element);
    if (constraints.length === 0) {
      return element;
    }
    return {
      ...element,
      constraint: constraints.map((constraint) => (isRecord(constraint) && constraint.key === key ? change(constraint) : constraint)),
    };
  });
}
