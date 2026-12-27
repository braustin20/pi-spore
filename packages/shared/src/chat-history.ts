import Type, { type Static } from "typebox";
import type { ChatMessage } from "./chat.js";

export const ChatHistoryQuery = Type.Object(
  { before: Type.String({ pattern: "^[a-f0-9]{64}$" }) },
  { additionalProperties: false },
);

export const ChatTurnsQuery = Type.Object(
  {
    revision: Type.String({ pattern: "^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$" }),
    start: Type.String({ pattern: "^(0|[1-9][0-9]{0,9})$" }),
    limit: Type.String({ pattern: "^([1-9][0-9]?|100)$" }),
  },
  { additionalProperties: false },
);
export type ChatTurnsQuery = Static<typeof ChatTurnsQuery>;

export interface ChatCounts {
  revision: string;
  total: number;
  turnCount: number;
  markerCount: number;
}

export interface ChatAppend extends ChatCounts {
  position: number;
  compaction?: ChatMessage;
}

export interface ChatWindow extends ChatCounts {
  /** Absolute position of messages[0] on this revision. */
  start: number;
  before?: string;
}

export interface ChatHistoryPage extends ChatWindow {
  messages: ChatMessage[];
}

export type ChatMarker = { position: number; timestamp?: number } & (
  | { type: "user"; ordinal: number; excerpt: string }
  | { type: "compaction"; tokensBefore?: number }
);

export interface ChatTurns extends ChatCounts {
  start: number;
  markers: ChatMarker[];
}
