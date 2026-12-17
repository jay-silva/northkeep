
const SECRET_HEX_LENGTH = 64;
const GROUP_SIZE = 4;

export function formatDeviceSecretGroups(hex: string): string {
  const compact = hex.trim().toLowerCase();
  if (!new RegExp(`^[0-9a-f]{${SECRET_HEX_LENGTH}}$`).test(compact)) {
    throw new Error('Not a 64-character hex device secret.');
  }
  const groups: string[] = [];
  for (let i = 0; i < compact.length; i += GROUP_SIZE) {
    groups.push(compact.slice(i, i + GROUP_SIZE));
  }
  return groups.join(' ');
}
