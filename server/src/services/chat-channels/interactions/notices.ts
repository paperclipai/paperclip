export const CHAT_SELECTION_REQUIRED_NOTICE =
  "Choose at least one option, then select Submit answer.";
export const CHAT_NO_TASKS_SELECTED_NOTICE =
  "No tasks were created. Select at least one task, then choose Create selected.";
export function chatCheckboxSelectionCountNotice(
  minimum: number,
  maximum: number,
): string {
  return `That selection was not saved. ${minimum === maximum ? `Select exactly ${minimum}` : `Select between ${minimum} and ${maximum}`} checks, then save.`;
}
