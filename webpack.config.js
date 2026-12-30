const path = require('path');

module.exports = {
  entry: './src/main.ts',
  target: 'node',
  // Explicit production mode: deterministic minify-free node bundle
  // (minifying server code buys nothing and breaks stack traces).
  mode: 'production',
  optimization: { minimize: false },
  // Server runtime resolves dependencies from node_modules at runtime —
  // bundling them bloats main.js and can break native/optional deps.
  // Externalize every bare (package) import; relative imports inside
  // bundled code stay traced. '@fastify/static' is an optional peer of
  // @nestjs/serve-static we don't use (express platform); loadPackage()
  // handles its absence at runtime.
  externals: [
    ({ request }, callback) => {
      if (request && !request.startsWith('.') && !request.startsWith('/')) {
        return callback(null, `commonjs ${request}`);
      }
      callback();
    },
  ],
  devtool: 'source-map',
  output: {
    path: path.join(__dirname, 'dist'),
    filename: 'main.js',
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        use: 'ts-loader',
        exclude: /node_modules/,
      },
    ],
  },
  resolve: {
    extensions: ['.ts', '.js'],
  },
};
