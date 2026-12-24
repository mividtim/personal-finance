import {publicRegisterScope} from './register-scope.mjs'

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

function projectedPage(content, page, scope, main, extraScripts = '') {
  const attribute = value => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return content.replace(/<html lang="en"[^>]*>/, () =>
    `<html lang="en" data-scope-page="${page}" data-public-scope="${attribute(JSON.stringify(scope))}">`)
    .replace(`<script src="/${main}"></script>`,
      extraScripts + '<script type="module" src="/register-scope.mjs"></script>')
}

// These transformations take the trusted public projection explicitly. The
// version 2 fixture listener continues to use its existing fixture templates.
export function scopedRegisterHtml(content, projection) {
  const scope = publicRegisterScope(projection)
  const activeForecast = scope?.opening === 'approved-closes' ? scope.forecast : null
  content = signedRegisterOptions(withoutWorksheet(withoutRehearsal(content), activeForecast), {
    forecast:activeForecast, statementImport:scope?.statementImport, label:'Signed checking register.',
  }).replaceAll('Fictional checking register', 'Checking register')
    .replace('2034 forecast · Reserve $500.00', '')
    .replace('<option value="">Fictional sample balance ($1,000.00)</option>', '')
    .replace('Return to the 2034 register', 'Return to the register')
    .replace('Import a fictional statement', 'Import a statement')
    .replace('up to 366 projected days', 'within the account’s forecast limit')
    .replace(' min="2034-01-01" max="2034-12-31"', '')
    .replace('<form id="opening-form">', '<form id="opening-form" hidden>')
  return projectedPage(content, 'register', scope, 'register.js')
}

export function scopedStatementImportHtml(content, projection) {
  const scope = publicRegisterScope(projection)
  content = content.replace('Import a fictional statement', 'Import a statement')
    .replace('Import a fictional checking statement', 'Import a checking statement')
    .replace('Use invented data only for <code>fictional-checking</code>. Enter one statement covering up to 62 days in 2034.', '')
    .replace('<p></p>', '<p id="import-scope"></p>')
    .replaceAll(' min="2034-01-01" max="2034-12-31"', '')
    .replaceAll('maxlength="16"', 'maxlength="21"')
    .replace('<button id="preview">', '<button id="preview" disabled>')
    .replace('method="post" action="/statement-import/preview" autocomplete="off">', 'method="post" action="/statement-import/preview" autocomplete="off" hidden>')
    .replace('Fictional CSV', 'Statement CSV')
  return projectedPage(content, 'import', scope, 'candidate-statement-import.js',
    '<script src="/register-csv-parser.js"></script>\n')
}
