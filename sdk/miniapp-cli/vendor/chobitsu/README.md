# chobitsu 1.8.6

The Chrome DevTools Protocol in JavaScript (<https://github.com/liriliri/chobitsu>, MIT), which
`mentra-miniapp dev` runs in a development build's page so it can be inspected from this computer
(`src/devtools.ts`). `chobitsu.js` is the package's self-contained `dist/chobitsu.js`, copied as
published: the npm package would also install the dependencies of its unbundled build (axios,
core-js, html2canvas…), which this never loads.

To update it: `npm pack chobitsu@<version>`, copy `package/dist/chobitsu.js` and `LICENSE` here, and
change the version above.
