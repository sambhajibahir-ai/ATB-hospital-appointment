const { createApp } = require('../server');

let handler;

module.exports = (req, res) => {
  if (!handler) {
    handler = createApp().handleRequest;
  }
  return handler(req, res);
};
