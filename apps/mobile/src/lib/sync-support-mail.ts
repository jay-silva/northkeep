
export const SUPPORT_EMAIL = 'support@northkeep.ai';

export const SUPPORT_MAIL_SUBJECT = 'NorthKeep sync access request';

export function buildSupportMailBody(accountId: string | null): string {
  const idBlock = accountId
    ? `My account id is:\n${accountId}\n\n`
    : `I could not read my account id on this phone. Please help me identify my account.\n\n`;
  return (
    'Hello NorthKeep support,\n\n' +
    'I would like to turn on sync for my account.\n\n' +
    idBlock +
    'Thank you.'
  );
}

export function buildSupportMailto(accountId: string | null): string {
  const subject = encodeURIComponent(SUPPORT_MAIL_SUBJECT);
  const body = encodeURIComponent(buildSupportMailBody(accountId));
  return `mailto:${SUPPORT_EMAIL}?subject=${subject}&body=${body}`;
}
