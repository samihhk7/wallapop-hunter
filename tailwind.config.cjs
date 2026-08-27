/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./index.html",                    // Check if index.html is in root
    "./src/**/*.{html,js,ts,jsx,tsx}"  // Check EVERY file inside src
  ],
  theme: {
    extend: {
      // "Refined Current" palette — warm-charcoal ground + one confident violet
      // accent, replacing the old slate + 7-simultaneous-accent scheme in Hunt.
      colors: {
        void: '#17181f',
        panel: '#1f212b',
        line: '#2f313f',
        line2: '#3a3d4d',
        ink: '#f3f3f6',
        ink2: '#c7c9d6',
        inksoft: '#9497a8',
        inkfaint: '#6c6f82',
        accent: {
          DEFAULT: '#7c6cf0',
          light: '#9c8ff5',
          dark: '#6656d6',
        },
      },
      fontFamily: {
        display: ['Sora', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        sans: ['"Work Sans"', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
    },
  },
  plugins: [],
}