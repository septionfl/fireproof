import { xcss } from "@forge/react";

// The border of a card: a card of an assessment's summary, and a step of Onboarding. Version 12.6.1
// of @forge/react has no "border.radius.200" radius, so the radius is "radius.large".
export const CARD = xcss({ borderColor: "color.border", borderWidth: "border.width", borderStyle: "solid", borderRadius: "radius.large", padding: "space.150" });
