# Contributing to Floopy

We love contributions! Follow these steps to submit changes:

## How to Contribute
1. **Fork the Repository** on GitHub.
2. **Create a Feature Branch** (`git checkout -b feature/amazing-feature`).
3. **Commit Your Changes** (`git commit -m 'Add some amazing feature'`).
   - Ensure you keep the codebase lightweight and maintain the neobrutalist look (thick black outlines, hard shadows, flat colors).
   - Test your changes locally by reloading the extension in Chrome.
4. **Push to the Branch** (`git push origin feature/amazing-feature`).
5. **Open a Pull Request** to the main repository.

## Coding Guidelines
- **No Heavy Libraries:** Keep the extension native and fast. Do not introduce dependencies unless necessary.
- **Maintain CSS Tokens:** Use the predefined CSS variables in [popup.css](file:///d:/Project/MyDrive%20-%20Google%20drive%20data%20downloader/popup/popup.css) (`--cyan`, `--pink`, `--dark`, etc.) to maintain visual consistency.
- **Keep Code Documented:** Add short explanations for API wrappers and hook listeners.
