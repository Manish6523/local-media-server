const path = require('path');
const app = path.resolve(__dirname, '../new-webos-build');

module.exports = {
  content: [path.join(app, '*.html'), path.join(app, '*.js')],
  theme: {
    extend: {
      colors: {
        deep: '#0b0c10',
        brand: '#8b5cf6'
      }
    }
  }
};
