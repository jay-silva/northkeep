export const SUPPORT_EMAIL = 'support@northkeep.ai';

/** Neutral subject line. No price, no link, no purchase verb. */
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

/**
 * A complete `mailto:` URL for React Native Linking.openURL. Subject and body
 * are percent-encoded. The address and scheme are steering-clean (no http, no
 * www, no price).
 */
export function buildSupportMailto(accountId: string | null): string {
  const subject = encodeURIComponent(SUPPORT_MAIL_SUBJECT);
  const body = encodeURIComponent(buildSupportMailBody(accountId));
  return `mailto:${SUPPORT_EMAIL}?subject=${subject}&body=${body}`;
}
