// MRR session modes; an unknown mode allows nothing.
export const roomModes = Object.freeze(['open', 'turns', 'restricted', 'admin', 'lockdown']);
export const defaultModes = Object.freeze(['open', 'turns']);

export function modeSelection(value = defaultModes) {
  if (!Array.isArray(value) || value.some((mode) => !roomModes.includes(mode)))
    throw Error('Invalid MRR access mode selection');
  return roomModes.filter((mode) => value.includes(mode));
}

// The mode the room's administrator chose. MRR's session.mode is the access
// rule it enforces, which is 'admin' while the server is Restricted.
export const roomMode = (session) => session?.serverMode ?? session?.mode ?? null;

export function permitsMode(selection = defaultModes, mode) {
  return roomModes.includes(mode) && selection.includes(mode);
}
