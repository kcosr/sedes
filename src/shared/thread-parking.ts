const park = { untilDone: false, label: "Park" } as const;
export const parkUntilDone = {
  untilDone: true,
  label: "Park until done",
} as const;

export function threadParkAction(parkUntilTurnEnd: boolean) {
  return parkUntilTurnEnd ? parkUntilDone : park;
}
