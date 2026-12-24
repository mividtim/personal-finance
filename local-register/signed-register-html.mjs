export function withoutRehearsal(content) {
  return content.replace(/<section id="statement-rehearsal"[^>]*>[\s\S]*?<\/section>/, '')
    .replace('<script src="/statement-rehearsal.js"></script>', '')
}

export function signedRegisterOptions(content, {create, forecast, statementImport, label}) {
  if (forecast) {
    content = content.replace('<form id="opening-form">', '<form id="opening-form" hidden>')
      .replace('<form id="forecast-range">', '<form id="forecast-range" data-signed-range>')
      .replace('<input name="close" type="date" disabled>',
        `<input name="close" type="date" min="${forecast.firstClose}" max="${forecast.lastDay}" disabled>`)
      .replace('<input name="end" type="date" disabled>',
        `<input name="end" type="date" min="${forecast.firstClose}" max="${forecast.lastDay}" disabled>`)
      .replace('  <button disabled>Apply date range</button>',
        '  <button disabled>Apply date range</button> <a href="/">Return to the 2034 register</a>')
  } else {
    content = content.replace(/<form id="forecast-range">[\s\S]*?<\/form>/, '')
  }
  if (statementImport) {
    const heading = '<h2>Scheduled entries and tracked check effects</h2>'
    content = content.replace(heading, '<p><a href="/statement-import">Import a fictional statement</a></p>' + heading)
  }
  if (!create) content = content.replace('<form id="entry">', '<form id="entry" data-edit-only hidden>')
  return content.replace('Local PostgreSQL test only.', label)
}

export function withoutWorksheet(content, forecast) {
  content = content.replace(/<section id="worksheet-preview"[^>]*>[\s\S]*?<\/section>/, '')
  return forecast ? content : content.replace(/<p id="saved-close-picker">[\s\S]*?<\/p>/, '')
}
