/* 试点服务客户端。页面用相对路径请求 api/，GitHub Pages 上没有这个接口时会降级到本机数据。 */
(function (global) {
  var Pilot = {
    online: false,
    token: '',
    user: null,
    readyPromise: null,

    probe: function () {
      var self = this;
      if (!self.readyPromise) {
        self.token = localStorage.getItem('hf_api_token') || '';
        self.readyPromise = fetch('api/health', { cache: 'no-store' }).then(function (res) {
          return res.ok ? res.json() : null;
        }).then(function (body) {
          self.online = !!(body && body.ok);
          if (self.online && self.token) return self.me();
          return null;
        }).catch(function () {
          self.online = false;
          return null;
        });
      }
      return self.readyPromise;
    },

    request: function (path, opts) {
      var self = this;
      opts = opts || {};
      var headers = { 'Content-Type': 'application/json' };
      if (self.token) headers.Authorization = 'Bearer ' + self.token;
      return fetch(path, {
        method: opts.method || 'GET',
        headers: headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        cache: 'no-store'
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (res.status === 401) {
            self.token = '';
            self.user = null;
            localStorage.removeItem('hf_api_token');
          }
          if (!res.ok) {
            var error = new Error(data.error || '请求失败');
            error.status = res.status;
            throw error;
          }
          return data;
        });
      });
    },

    login: function (phone, code, extra) {
      var self = this;
      var body = extra && extra.method === 'wechat'
        ? { method: 'wechat', name: extra.name }
        : { phone: phone, code: code, name: extra && extra.name };
      return self.request('api/auth/login', { method: 'POST', body: body }).then(function (data) {
        self.token = data.token;
        self.user = data.user;
        self.online = true;
        localStorage.setItem('hf_api_token', data.token);
        return data.user;
      });
    },

    logout: function () {
      var self = this;
      var done = function () {
        self.token = '';
        self.user = null;
        localStorage.removeItem('hf_api_token');
      };
      if (!self.token) {
        done();
        return Promise.resolve();
      }
      return self.request('api/auth/logout', { method: 'POST', body: {} }).then(done, done);
    },

    me: function () {
      var self = this;
      return self.request('api/me').then(function (data) {
        self.user = data.user;
        return data.user;
      }).catch(function () {
        self.user = null;
        return null;
      });
    }
  };
  global.Pilot = Pilot;
})(window);
