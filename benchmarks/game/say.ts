import { V2_SAY_PREFIX } from '../../examples/game-slice/src/game.ts';
import type { RoomSayEvent } from '../../examples/game-slice/src/game.ts';
import { isRecord } from '../../packages/core/src/shared/validation.ts';

/** Strip exactly the game-slice v2 marker, never arbitrary bracketed text. */
export function roomSay(payload: unknown): RoomSayEvent | undefined {
  if (
    !isRecord(payload) ||
    typeof payload.from !== 'string' ||
    typeof payload.text !== 'string'
  ) {
    return undefined;
  }
  const { from, text } = payload;
  return {
    from,
    text: text.startsWith(V2_SAY_PREFIX)
      ? text.slice(V2_SAY_PREFIX.length)
      : text,
  };
}
