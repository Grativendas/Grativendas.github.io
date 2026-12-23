/* Impressão pelo site. Três caminhos:
 *  - qz:        QZ Tray instalado no computador, impressora padrão, sem janela;
 *  - direta:    Web Serial, impressora Bluetooth pareada ou USB em modo serial;
 *  - navegador: janela de impressão do aparelho, funciona em qualquer um.
 * Os erros saem com um código curto, que o app traduz para o lojista. */
(function () {
  var fila = Promise.resolve();
  var porta = null;

  // Duas impressões seguidas disputariam a mesma conexão: uma de cada vez.
  function emFila(tarefa) {
    var feita = fila.then(tarefa);
    fila = feita.catch(function () {});
    return feita;
  }

  function erro(codigo) { return new Error(codigo); }

  function limite(promessa, ms, codigo) {
    return new Promise(function (ok, falha) {
      var t = setTimeout(function () { falha(erro(codigo)); }, ms);
      promessa.then(
        function (v) { clearTimeout(t); ok(v); },
        function (e) { clearTimeout(t); falha(e); });
    });
  }

  function sha256(texto) {
    return crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto)).then(function (h) {
      return Array.from(new Uint8Array(h)).map(function (b) {
        return b.toString(16).padStart(2, '0');
      }).join('');
    });
  }

  async function qzConectado() {
    if (typeof qz === 'undefined') throw erro('qz-fechado');
    if (qz.websocket.isActive()) return;
    qz.api.setPromiseType(function (resolver) { return new Promise(resolver); });
    qz.api.setSha256Type(sha256);
    try {
      await limite(qz.websocket.connect(), 15000, 'qz-fechado');
    } catch (e) {
      throw erro('qz-fechado');
    }
  }

  async function pegarPorta() {
    if (porta) return porta;
    var liberadas = await navigator.serial.getPorts();
    if (liberadas.length === 1) {
      porta = liberadas[0];
    } else {
      try {
        porta = await navigator.serial.requestPort();
      } catch (e) {
        // NotFoundError: a pessoa fechou a lista ou não havia nada nela.
        throw erro(e && e.name === 'NotFoundError' ? 'sem-escolha' : 'sem-permissao');
      }
    }
    return porta;
  }

  var ehCelular = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  // O papel de bobina não tem altura fixa: mede o cupom e pede uma página
  // exatamente daquele tamanho.
  function ajustarPagina(doc, larguraMm) {
    // O botão da aba não sai no papel, então não entra na conta.
    var botao = doc.getElementById('imprimir');
    if (botao) botao.style.display = 'none';
    var alturaMm = Math.ceil(doc.body.getBoundingClientRect().height * 25.4 / 96) + 6;
    if (botao) botao.style.display = '';
    var estilo = doc.createElement('style');
    estilo.textContent = '@page { size: ' + larguraMm + 'mm ' +
        Math.max(alturaMm, larguraMm + 1) + 'mm; margin: 0; }';
    doc.head.appendChild(estilo);
  }

  function imprimirEmIframe(html, larguraMm) {
    var antigo = document.getElementById('cupom-impressao');
    if (antigo) antigo.remove();
    var quadro = document.createElement('iframe');
    quadro.id = 'cupom-impressao';
    quadro.setAttribute('aria-hidden', 'true');
    quadro.style.cssText = 'position:fixed;left:-9999px;top:0;border:0;height:10px;width:' + larguraMm + 'mm';
    return new Promise(function (ok, falha) {
      quadro.onload = function () {
        try {
          // Alguns navegadores embutidos ignoram print() sem dar erro. O
          // beforeprint só dispara quando a janela abre de verdade.
          var abriu = false;
          quadro.contentWindow.addEventListener('beforeprint', function () { abriu = true; });
          ajustarPagina(quadro.contentDocument, larguraMm);
          quadro.contentWindow.focus();
          quadro.contentWindow.print();
          setTimeout(function () { abriu ? ok(true) : falha(erro('sem-janela')); }, 1000);
        } catch (e) { falha(erro('sem-janela')); }
      };
      quadro.srcdoc = html;
      document.body.appendChild(quadro);
    });
  }

  window.gvImpressao = {
    ehCelular: function () { return ehCelular; },
    temDireta: function () { return 'serial' in navigator; },

    qz: function (hex) {
      return emFila(async function () {
        await qzConectado();
        var impressora;
        try {
          impressora = await qz.printers.getDefault();
        } catch (e) { throw erro('qz-sem-impressora'); }
        if (!impressora) throw erro('qz-sem-impressora');
        await qz.print(qz.configs.create(impressora),
            [{ type: 'raw', format: 'command', flavor: 'hex', data: hex }]);
        return true;
      });
    },

    direta: function (hex) {
      return emFila(async function () {
        if (!('serial' in navigator)) throw erro('sem-suporte');
        var p = await pegarPorta();
        try {
          if (!p.writable) await limite(p.open({ baudRate: 9600 }), 20000, 'sem-conexao');
        } catch (e) {
          porta = null;
          throw erro('sem-conexao');
        }
        var dados = new Uint8Array(hex.match(/../g).map(function (h) { return parseInt(h, 16); }));
        var escritor = p.writable.getWriter();
        try {
          await limite((async function () {
            for (var i = 0; i < dados.length; i += 512) {
              await escritor.write(dados.subarray(i, i + 512));
            }
          })(), 30000, 'sem-conexao');
        } catch (e) {
          escritor.abort().catch(function () {});
          throw erro('sem-conexao');
        } finally {
          escritor.releaseLock();
          // Fecha depois de a impressora esvaziar a memória; aberta, a porta
          // impediria outro aparelho de imprimir.
          await new Promise(function (r) { setTimeout(r, 600); });
          await limite(p.close(), 5000, 'sem-conexao').catch(function () { porta = null; });
        }
        return true;
      });
    },

    esquecer: async function () {
      porta = null;
      if (!('serial' in navigator)) return true;
      var liberadas = await navigator.serial.getPorts();
      for (var i = 0; i < liberadas.length; i++) {
        if (liberadas[i].forget) await liberadas[i].forget();
      }
      return true;
    },

    navegador: async function (html, larguraMm) {
      // No celular o print() de um iframe pode imprimir a página de trás:
      // abre o cupom em outra aba, com botão para imprimir de novo.
      if (ehCelular) {
        var aba = window.open('', '_blank');
        if (!aba) throw erro('aba-bloqueada');
        aba.document.write(html);
        aba.document.close();
        var botao = aba.document.getElementById('imprimir');
        if (botao) botao.addEventListener('click', function () { aba.print(); });
        ajustarPagina(aba.document, larguraMm);
        setTimeout(function () { try { aba.print(); } catch (e) {} }, 400);
        return true;
      }
      return imprimirEmIframe(html, larguraMm);
    },
  };
})();
