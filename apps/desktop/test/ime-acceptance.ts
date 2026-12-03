export interface ManualImeObservation {
  value: string;
  events: Array<{ type: string; trusted: boolean; value: string }>;
}

export function manualImeAccepted(observation: ManualImeObservation, expected = "中文协作正常") {
  // The local IME run emitted trusted start/update events and untrusted commits.
  // Require the real composition sequence and committed text, not a paste/fill.
  return (
    observation.value === expected &&
    observation.events.some((event) => event.type === "compositionstart" && event.trusted) &&
    observation.events.some((event) => event.type === "compositionupdate" && event.trusted) &&
    observation.events.some((event) => event.type === "compositionend" && event.value === expected)
  );
}
