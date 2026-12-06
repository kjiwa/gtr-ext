export type Message = { type: "cancel" | "dismiss"; id: string } | { type: "seal"; key: string; listed: number } | { type: "removeExport"; key: string } | { type: "clearFinished" | "wake" };
