import type { NextConfig } from 'next';

import analyzer from '@next/bundle-analyzer';

const nextConfig: NextConfig = {
	compiler: {
		removeConsole: {
			exclude: ['error'],
		},
	},

	eslint: {
		// Warning: This allows production builds to successfully complete even if your project has ESLint errors.
		ignoreDuringBuilds: true,
	},

	turbopack: {
		resolveAlias: {
			'@/*': './src/*',
		},
	},

	experimental: {
		optimizePackageImports: [
			'@heroicons/react/20/solid',
			'@heroicons/react/24/solid',
			'@heroicons/react/24/outline',
			'icon-library',
		],
	},

	images: {
		deviceSizes: [360, 600, 1200],
		formats: ['image/avif', 'image/webp'],
		minimumCacheTTL: 2678400,
	},

	productionBrowserSourceMaps: process.env.ANALYZE === 'true' ? true : false,

	pageExtensions: ['js', 'jsx', 'md', 'mdx', 'ts', 'tsx'],
};

const withBundleAnalyzer = analyzer({
	enabled: process.env.ANALYZE === 'true',
});

export default withBundleAnalyzer(nextConfig);
