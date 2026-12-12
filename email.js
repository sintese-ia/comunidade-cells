// ---------------------------------------------------------------- e-mail DIRETO (sem Klaviyo)
// Decisão do Gabriel, 12/12/26: "tudo para ser o próprio app, ao invés de colocar pelo
// Klaviyo". O app passa a MANDAR o e-mail, não um evento — o template mora NESTE repo e a
// variável é preenchida AQUI, pelo servidor. Isso mata a classe inteira de bug do
// `{{ person|lookup }}` (lote 169, 13/11: senha certa no banco, e-mail em branco, trava).
//
// Transporte: Resend (api.resend.com). Escolhido porque a API é um POST e o envio assina
// DKIM do nosso domínio — "pelo DNS", como o Gabriel pediu. Os registros DNS moram no
// Cloudflare (token com DNS:Edit existe — ver cells-infra/dns-email-autenticacao.md).
//
// LIGA com DUAS envs no serviço (Easypanel): EMAIL_DIRETO=1 e EMAIL_KEY=<re_...>.
// Sem as duas, ligado() devolve false e o server segue no caminho antigo (evento Klaviyo)
// — o deploy desta mudança NÃO muda comportamento nenhum sozinho.
//
// ⚠️ 200 do Resend = ACEITO pelo provedor, não entregue na caixa. Ainda assim é um degrau
// mais honesto que o 202 do Klaviyo (que só dizia "evento entrou"; se o flow estivesse
// desligado, nada saía e ninguém via). Aqui não existe flow: aceitou, vai.
const fs = require('fs'), path = require('path'), https = require('https');

// Remetente e reply-to IGUAIS aos do flow do Klaviyo que estava no ar (lidos da API em
// 12/12): a creator não pode ver o mesmo e-mail chegar de outro nome de um dia pro outro.
const DE    = process.env.EMAIL_FROM  || 'Cells - Oficial <contato@cells.com.br>';
const REPLY = process.env.EMAIL_REPLY || 'gabriel@cells.com.br';

function ligado() { return process.env.EMAIL_DIRETO === '1' && !!process.env.EMAIL_KEY; }

const esc = s => String(s == null ? '' : s)
  .replace(/[<>&"]/g, m => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[m]));

// Os templates são lidos UMA vez e ficam em cache: o arquivo só muda com deploy, e deploy
// recicla o processo. Ler do disco a cada envio seria pagar I/O por nada.
const cache = {};
function tpl(nome) {
  if (!/^[a-z-]+$/.test(nome)) throw new Error('nome de template inválido: ' + nome);
  if (!cache[nome])
    cache[nome] = fs.readFileSync(path.join(__dirname, 'emails', nome + '.html'), 'utf8');
  return cache[nome];
}

// Render minúsculo, de propósito — duas construções e mais nenhuma:
//   <!--#se chave--> ... <!--/se-->   bloco que SOME quando a variável é falsy
//   {{chave}}                        valor SEMPRE escapado
//   {{&chave}}                       cru — SÓ para HTML montado pelo próprio servidor
//                                    (lista de anexos); nunca para dado digitado por gente.
// Sem laço, sem filtro, sem lookup: se o e-mail precisa de lógica, a lógica é do servidor.
function render(nome, vars) {
  let h = tpl(nome);
  h = h.replace(/<!--#se (\w+)-->([\s\S]*?)<!--\/se-->/g,
    (_, k, bloco) => (vars[k] ? bloco : ''));
  h = h.replace(/{{&(\w+)}}/g, (_, k) => String(vars[k] == null ? '' : vars[k]));
  h = h.replace(/{{(\w+)}}/g, (_, k) => esc(vars[k]));
  return h;
}

function postResend(corpo) {
  const body = Buffer.from(JSON.stringify(corpo));
  return new Promise((ok, err) => {
    const r = https.request({
      hostname: 'api.resend.com', path: '/emails', method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.EMAIL_KEY,
                 'Content-Type': 'application/json', 'Content-Length': body.length },
    }, res => {
      let b = '';
      res.on('data', c => b += c);
      res.on('end', () => {
        let j = null; try { j = JSON.parse(b); } catch (e) {}
        ok({ status: res.statusCode, json: j, txt: b });
      });
    });
    r.on('error', err);
    r.setTimeout(25000, () => r.destroy(new Error('timeout no Resend')));
    r.write(body); r.end();
  });
}

// Envia UM e-mail. Lança em qualquer coisa que não seja 200 — quem chama já trata erro de
// evento hoje (email_log estado 'falhou' + tela vermelha), e o mesmo caminho serve aqui.
async function enviar({ para, assunto, template, vars, replyTo }) {
  if (!ligado()) throw new Error('EMAIL_DIRETO/EMAIL_KEY não configurados');
  if (!para) throw new Error('sem destinatário');
  const r = await postResend({
    from: DE, to: [para], subject: assunto,
    html: render(template, vars || {}),
    reply_to: replyTo || REPLY,
  });
  if (r.status !== 200)
    throw new Error('Resend HTTP ' + r.status + ' ' + String(r.txt).slice(0, 200));
  // o id do Resend vai pro email_log: é com ele que se investiga entrega no painel deles
  return { resend_id: r.json && r.json.id || null };
}

module.exports = { ligado, enviar, render };
