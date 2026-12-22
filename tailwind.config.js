/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ['./public/index.html', './public/assets/app.js'],
  theme: {
    extend: {
      fontFamily: { sans: ['Cairo', 'sans-serif'] },
      colors: {
        ocean: { 950: '#06101f', 900: '#0f172a', 800: '#1e293b' },
        aqua: { 400: '#22d3ee', 500: '#06b6d4', 600: '#0891b2', 700: '#0e7490' }
      }
    }
  },
  plugins: []
};
