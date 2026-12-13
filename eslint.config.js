import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules", "build", "fixtures", "shopify-omnibus-vault-loop-kit", ".react-router"] },
  ...tseslint.configs.recommended,
);
