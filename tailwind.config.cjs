/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./index.html",                    // Check if index.html is in root
    "./src/**/*.{html,js,ts,jsx,tsx}"  // Check EVERY file inside src
  ],
  theme: {
    extend: {},
  },
  plugins: [],
}