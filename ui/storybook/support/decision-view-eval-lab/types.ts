export interface DecisionViewArchetype {
  id: string;
  number: number;
  slug: string;
  name: string;
  shortName: string;
  category: string;
  title: string;
  prompt: string;
  submitLabel: string;
  defaultHeight: number;
  html: string;
  data: Record<string, unknown>;
  media?: Record<string, string>;
  whatMakesItGood: string;
}
