const park = { whenDone: false, label: "Park" } as const;
export const parkWhenDone = { whenDone: true, label: "Park when done" } as const;
export const settleWhenDone = "Settle when done";

export function threadParkAction(whenDone: boolean) {
  return whenDone ? parkWhenDone : park;
}

export function turnActionLabel(action: "park" | "settle") {
  return action === "park" ? parkWhenDone.label : settleWhenDone;
}
