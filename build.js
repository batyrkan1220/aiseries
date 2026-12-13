// Сборка Mini App для продакшена: сжимает и запутывает код страницы (dist/index.html).
// Запускается при сборке Docker; сервер сам берёт dist/index.html, если он есть.
const fs = require('fs');
const { minify } = require('html-minifier-terser');
(async () => {
  const src = fs.readFileSync('index.html', 'utf8');
  const out = await minify(src, {
    collapseWhitespace: true, removeComments: true, minifyCSS: true,
    minifyJS: { compress: { passes: 2, drop_console: true }, mangle: { toplevel: true }, format: { comments: false } }
  });
  fs.mkdirSync('dist', { recursive: true });
  fs.writeFileSync('dist/index.html', out);
  console.log(`index.html: ${src.length} → ${out.length} байт`);
})().catch(e => { console.error(e); process.exit(1); });
