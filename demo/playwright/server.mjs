// A small shop that the tests visit. Some of its pages wait for the server, as real ones do: a search takes half a
// second, a payment one second and a report two seconds to settle.
import { createServer } from 'node:http';

const SEARCH_DELAY = 500;
const PAY_DELAY = 1000;
const REPORT_DELAY = 2000;

const PRODUCTS = [
  { id: 1, name: 'Anvil', price: 40 },
  { id: 2, name: 'Bellows', price: 25 },
  { id: 3, name: 'Chisel', price: 12 },
  { id: 4, name: 'Drill', price: 60 },
  { id: 5, name: 'Easel', price: 35 },
];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr'];
const NAV = ['products', 'cart', 'search', 'contact', 'about', 'faq', 'settings'];

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function page(title, body, script = '') {
  const nav = NAV.map((name) => `<a href="/${name}">${name}</a>`).join(' ');
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title} | Shop</title></head>
<body>
<nav aria-label="Main"><a href="/">Home</a> ${nav}</nav>
<main>${body}</main>
<footer><small>Shop demo.</small></footer>
<script>${script}</script>
</body>
</html>`;
}

const productList = PRODUCTS.map(
  ({ id, name, price }) =>
    `<li data-name="${name.toLowerCase()}"><span>${name}</span> <span>$${price}</span> <button data-add="${id}">Add ${name}</button></li>`,
).join('');

const PAGES = {
  '/': () => page('Home', '<h1>Welcome to the shop</h1><p>Tools for makers.</p>'),
  '/about': () => page('About', '<h1>About us</h1><p>We have sold tools since 1923.</p>'),
  '/faq': () =>
    page(
      'FAQ',
      '<h1>Questions</h1><details><summary>Shipping</summary><p>We ship in two days.</p></details><details><summary>Returns</summary><p>Returns take 30 days.</p></details>',
    ),
  '/products': () =>
    page(
      'Products',
      `<h1>Products</h1><label>Filter <input id="filter"></label><ul id="products">${productList}</ul>`,
      `document.getElementById('filter').addEventListener('input', (event) => {
        for (const item of document.querySelectorAll('#products li'))
          item.hidden = !item.dataset.name.includes(event.target.value.toLowerCase());
      });
      for (const button of document.querySelectorAll('[data-add]'))
        button.addEventListener('click', () => {
          const cart = JSON.parse(localStorage.getItem('cart') || '[]');
          cart.push(Number(button.dataset.add));
          localStorage.setItem('cart', JSON.stringify(cart));
        });`,
    ),
  '/cart': () =>
    page(
      'Cart',
      '<h1>Cart</h1><ul id="lines"></ul><p>Total: <output id="total">$0</output></p><button id="clear">Clear</button> <button id="pay">Pay</button><p id="status" role="status"></p>',
      `const products = ${JSON.stringify(PRODUCTS)};
      const render = () => {
        const cart = JSON.parse(localStorage.getItem('cart') || '[]');
        const items = cart.map((id) => products.find((product) => product.id === id));
        document.getElementById('lines').innerHTML = items.map((item) => '<li>' + item.name + '</li>').join('');
        document.getElementById('total').textContent = '$' + items.reduce((sum, item) => sum + item.price, 0);
      };
      document.getElementById('clear').addEventListener('click', () => { localStorage.removeItem('cart'); render(); });
      document.getElementById('pay').addEventListener('click', async () => {
        const status = document.getElementById('status');
        status.textContent = 'Processing payment';
        const response = await fetch('/api/pay', { method: 'POST' });
        const { receipt } = await response.json();
        status.textContent = 'Paid, receipt ' + receipt;
        localStorage.removeItem('cart');
        render();
      });
      render();`,
    ),
  '/search': () =>
    page(
      'Search',
      '<h1>Search</h1><form id="form"><input id="q" aria-label="Query"> <button>Search</button></form><p id="state" role="status"></p><ul id="results"></ul>',
      `document.getElementById('form').addEventListener('submit', async (event) => {
        event.preventDefault();
        document.getElementById('state').textContent = 'Searching';
        const response = await fetch('/api/search?q=' + encodeURIComponent(document.getElementById('q').value));
        const { results } = await response.json();
        document.getElementById('state').textContent = results.length + ' result(s)';
        document.getElementById('results').innerHTML = results.map((name) => '<li>' + name + '</li>').join('');
      });`,
    ),
  '/contact': () =>
    page(
      'Contact',
      '<h1>Contact</h1><form id="form" novalidate><label>Email <input id="email"></label> <label>Message <textarea id="message"></textarea></label> <button>Send</button></form><p id="error" role="alert"></p><p id="sent" role="status"></p>',
      `document.getElementById('form').addEventListener('submit', (event) => {
        event.preventDefault();
        const email = document.getElementById('email').value;
        const message = document.getElementById('message').value;
        document.getElementById('sent').textContent = '';
        if (!/^[^@\\s]+@[^@\\s]+$/.test(email)) document.getElementById('error').textContent = 'Enter a valid email.';
        else if (!message) document.getElementById('error').textContent = 'Enter a message.';
        else {
          document.getElementById('error').textContent = '';
          document.getElementById('sent').textContent = 'Thanks, we will write to ' + email + '.';
        }
      });`,
    ),
  '/settings': () =>
    page(
      'Settings',
      '<h1>Settings</h1><label><input id="dark" type="checkbox"> Dark mode</label> <label><input id="news" type="checkbox"> Newsletter</label>',
      `for (const id of ['dark', 'news']) {
        const box = document.getElementById(id);
        box.checked = localStorage.getItem(id) === 'on';
        box.addEventListener('change', () => localStorage.setItem(id, box.checked ? 'on' : 'off'));
      }`,
    ),
};

// A report that loads its rows from the server, which takes REPORT_DELAY.
const report = (id) =>
  page(
    `Report ${id}`,
    `<h1>Report ${id}</h1><p id="state" role="status">Loading</p><table id="rows" hidden><thead><tr><th>Month</th><th>Total</th></tr></thead><tbody></tbody></table>`,
    `fetch('/api/report/${id}').then((response) => response.json()).then(({ rows }) => {
      document.querySelector('#rows tbody').innerHTML = rows.map(([month, total]) => '<tr><td>' + month + '</td><td>' + total + '</td></tr>').join('');
      document.getElementById('rows').hidden = false;
      document.getElementById('state').textContent = 'Ready';
    });`,
  );

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const send = (status, type, body) => {
    res.writeHead(status, { 'content-type': type });
    res.end(body);
  };
  const json = (body) => send(200, 'application/json', JSON.stringify(body));
  let match;
  if (PAGES[url.pathname]) return send(200, 'text/html', PAGES[url.pathname]());
  if ((match = /^\/report\/(\d+)$/.exec(url.pathname))) return send(200, 'text/html', report(match[1]));
  if (url.pathname === '/api/search') {
    await wait(SEARCH_DELAY);
    const query = (url.searchParams.get('q') ?? '').toLowerCase();
    return json({ results: PRODUCTS.filter(({ name }) => name.toLowerCase().includes(query)).map(({ name }) => name) });
  }
  if ((match = /^\/api\/report\/(\d+)$/.exec(url.pathname))) {
    await wait(REPORT_DELAY);
    const id = Number(match[1]);
    return json({ rows: MONTHS.map((month, index) => [month, (id * 100 + index * 7) % 1000]) });
  }
  if (url.pathname === '/api/pay' && req.method === 'POST') {
    await wait(PAY_DELAY);
    return json({ receipt: 'R-1001' });
  }
  send(404, 'text/html', page('Not found', '<h1>Page not found</h1>'));
}).listen(Number(process.env.PORT ?? 4173), '127.0.0.1');
