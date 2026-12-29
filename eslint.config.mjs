import tseslint from "typescript-eslint";

export default [
	{ ignores: ["views/**/*", "build.mjs", "logs/**/*", "dist/**/*"] },
	...tseslint.configs.recommended,
	{
		ignores: ["logs/**/*", "dist/**/*", "edge/**/*", "eslint.config.mjs"],
		plugins: {
			"@typescript-eslint": tseslint.plugin,
		},
		languageOptions: {
			parser: tseslint.parser,
			parserOptions: {
				project: true,
			},
		},
		rules: {
			"@typescript-eslint/no-explicit-any": 0,
		},
	},
	{
		files: ["**/*.[js,jsx]"],
		...tseslint.configs.disableTypeChecked,
		ignores: ["logs/**/*", "dist/**/*", "edge/**/*", "eslint.config.mjs"],
	},
];
