/** The engine's messages say scope and connector; the screens say folder and our server. Real names stay as they are. */
export function plainWords(text: string): string {
  return text
    .replace(/(?<![-:.\w])scope(s?)(?![-:\w])/g, 'folder$1')
    .replace(/(?<![-:.\w])Scope(s?)(?![-:\w])/g, 'Folder$1')
    .replace(/\bUnshare\b/g, 'Stop sharing')
    .replace(/\bunshare\b/g, 'stop sharing')
    .replace(/(?:NorthKeep's |[Tt]he )?connector server/g, 'our server')
    .replace(/[Tt]he connector\b/g, 'our server')
    .replace(/Cloud Connect/g, 'our server')
    .replace(/^our server/, 'Our server');
}
