// MRR SessionControls keys. Unknown modes never grant access.
export const roomModes = Object.freeze(['open', 'turns', 'restricted', 'admin', 'lockdown']);
export const defaultModes = Object.freeze(['open', 'turns']);

export function modeSelection(value = defaultModes) {
  if (!Array.isArray(value) || value.some((mode) => !roomModes.includes(mode)))
    throw Error('Invalid MRR access mode selection');
  return roomModes.filter((mode) => value.includes(mode));
}

export function permitsMode(selection = defaultModes, mode) {
  return roomModes.includes(mode) && selection.includes(mode);
}
