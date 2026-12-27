// SPDX-License-Identifier: Apache-2.0
// What the tests share. They need Node.js only: no phone, no network, no packages.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// The provider file that is given, or ../provider.js. When it is kept apart from its page
// (`const PAGE = __PAGE__;`), page.html beside it is put in, as for a release.
export function load() {
  const file = process.argv[2] || fileURLToPath(new URL('../provider.js', import.meta.url));
  let source = fs.readFileSync(file, 'utf8');
  if (source.includes('__PAGE__')) {
    const html = fs.readFileSync(path.join(path.dirname(file), 'page.html'), 'utf8');
    source = source.replace('__PAGE__', () => JSON.stringify(html));
  }
  const page = JSON.parse(/^const PAGE = (".*");$/m.exec(source)[1]);
  return { source, page };
}

let bad = 0;
export function check(what, ok, found = '') {
  console.log(
    (ok ? '  ok   ' : '  BAD  ') +
      what +
      (ok ? '' : ': ' + (typeof found === 'string' ? found : JSON.stringify(found))),
  );
  if (!ok) bad++;
}
export function finish() {
  console.log(bad ? bad + ' BAD' : 'ALL OK');
  process.exit(bad ? 1 : 0);
}

// The message of what a promise fails with, '' when it does not.
export const failure = async promise => {
  try {
    await promise;
    return '';
  } catch (error) {
    return error.message;
  }
};
export const later = ms => new Promise(done => setTimeout(done, ms));
