FROM node:22.12.0-alpine

WORKDIR /app

COPY package.json package-lock.json ./

# Install exactly what package-lock.json lists (fails if it is out of date with package.json). --loglevel=error: the
# deprecation warnings of old dev tools (glob, the react-email CLI) print an author's email address into the build log.
RUN npm ci --loglevel=error

# Copy the rest of the application code
COPY . .

# Compile TypeScript files
RUN npm run build

# The running image keeps only what the server needs (no build, test or preview tooling)
RUN npm prune --omit=dev --loglevel=error

# Expose the application port
EXPOSE 8080

# Start the application using the compiled JavaScript file
CMD ["node", "dist/index.js"]