/* Every opening tag in the page template has its closing tag. A stray closer
   does not raise an error anywhere: it quietly pushes whole screens out of
   place (Dec 16, 2026: Session Dates and Members slid off to the side). */
const fs = require('fs'), path = require('path'), assert = require('assert');
const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
const tpl = html.slice(0, html.indexOf('<script type="text/x-dc"'))
  .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/g, '');
['div', 'section', 'sc-if', 'sc-for', 'button', 'span', 'label', 'a', 'p'].forEach(t => {
  const open = (tpl.match(new RegExp('<' + t + '[\\s>]', 'g')) || []).length;
  const close = (tpl.match(new RegExp('</' + t + '>', 'g')) || []).length;
  assert.strictEqual(open, close, '<' + t + '>: ' + open + ' opened, ' + close + ' closed');
});
console.log('markup: all tags balanced');
