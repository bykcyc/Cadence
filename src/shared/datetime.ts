/** The date and time of a meeting for the notes prompt ({{date}}), with the day of the week, in the
 *  language of the app (`locale`, e.g. "ru", "en"): with the weekday the model turns a deadline like
 *  "by Friday" into the right date. */
export function formatDateTime(iso: string, locale: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(locale, {
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}
