/**
 * Command Loader - Separate module to avoid circular dependencies
 */

const fs = require('fs');
const path = require('path');

let _cachedCommands = null;
let _cacheTime = 0;
const CACHE_TTL = 60000;

const normalizeName = (name) => (
  typeof name === 'string'
    ? name.trim().toLowerCase().replace(/^[/!.#!]+/, '')
    : ''
);

const toAliasList = (value) => {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return value ? [value] : [];
  return [];
};

const loadCommands = (forceReload = false) => {
  const now = Date.now();
  if (!forceReload && _cachedCommands && (now - _cacheTime < CACHE_TTL)) {
    return _cachedCommands;
  }

  const commands = new Map();
  const commandsPath = path.join(__dirname, '..', 'commands');
  
  if (!fs.existsSync(commandsPath)) {
    console.log('Commands directory not found');
    return commands;
  }
  
  const categories = fs.readdirSync(commandsPath).sort();
  
  categories.forEach(category => {
    const categoryPath = path.join(commandsPath, category);
    if (fs.statSync(categoryPath).isDirectory()) {
      const files = fs.readdirSync(categoryPath).filter(f => f.endsWith('.js')).sort();
      
      files.forEach(file => {
        const fullPath = path.join(categoryPath, file);
        try {
          if (forceReload) {
            delete require.cache[require.resolve(fullPath)];
          }
          const commandModule = require(fullPath);
          const command = commandModule.default || commandModule;
          const cmdName = normalizeName(command.pattern || command.name || command.command);

          if (!cmdName) return;
          if (command.edit === true) return;

          const aliases = [
            ...toAliasList(command.alias),
            ...toAliasList(command.aliases),
          ];

          commands.set(cmdName, command);
          aliases.forEach(alias => {
            const normalizedAlias = normalizeName(alias);
            if (normalizedAlias) commands.set(normalizedAlias, command);
          });
          
        } catch (error) {
          console.error(`Error loading command ${file}:`, error.message);
        }
      });
    }
  });
  
  _cachedCommands = commands;
  _cacheTime = now;
  return commands;
};

module.exports = { loadCommands };
