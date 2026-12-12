// Coleta automática. Roda DENTRO do app, não no n8n.
//
// Por quê aqui: o app já vive no Easypanel com o token da Meta em env var e o Postgres na rede
// interna. Pôr isso no n8n significaria duplicar a credencial, criar 4 workflows novos no meio
// dos 44 existentes (13 deles enviando mensagem, com regra dura de não encostar) e depender de
// mais uma peça no ar. O webhook de story fecha o argumento: este serviço já tem domínio
// público com SSL válido, então é só uma rota.
//
// Cada job é idempotente e registra o resultado em creator.job_log.

const https = require('https');

const GRAPH = process.env.GRAPH_VERSION || 'v21.0';
const IG_ID = process.env.IG_USER_ID || '17841405730329135';

// ---------------------------------------------------------------- http helpers
function req(url, opts = {}) {
  return new Promise((ok, err) => {
    const r = https.request(url, { method: opts.method || 'GET', headers: opts.headers || {} }, res => {
      const bufs = [];
      res.on('data', c => bufs.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(bufs);
        if (opts.raw) return ok({ status: res.statusCode, headers: res.headers, buf });
        try { ok(JSON.parse(buf.toString('utf8'))); }
        catch { err(new Error('resposta não-JSON de ' + String(url).slice(0, 60))); }
      });
    });
    r.on('error', err);
    r.setTimeout(opts.timeout || 60000, () => r.destroy(new Error('timeout')));
    if (opts.body) r.write(opts.body);
    r.end();
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- mídia local
// MEDIDO EM 08/08: a URL de VÍDEO do Apify morre em menos de 48h — coletada em 06/08, no dia 08
// devolvia 403. A de IMAGEM continua viva. Ou seja: guardar só a URL significa uma galeria onde
// o vídeo nunca toca, porque o job é semanal e a URL não sobrevive ao intervalo.
// Por isso o vídeo é BAIXADO na coleta e fica em creator.publicacao_midia (bytea).
//
// ⚠️ Isso tem CUSTO: 34 reels deram 361 MB, ~10 MB cada. Guardar tudo para sempre significa
// ~150 MB por mês de crescimento num banco que hoje inteiro é pequeno. Então há três limites:
//   1. teto por arquivo;
//   2. só baixa sozinho o que é recente — conteúdo velho fica com thumbnail e link;
//   3. o que foi baixado é apagado depois de 90 dias, EXCETO o que virou anúncio.
// O que passou do corte não some da tela: continua com métrica, capa e o botão de buscar sob
// demanda, que traz o arquivo de volta na hora.
const TETO_MIDIA = 60 * 1024 * 1024;   // 60 MB
const JANELA_AUTO = 90;                // dias: só baixa sozinho post mais novo que isso
const RETENCAO    = 90;                // dias guardados depois do download

async function guardarVideo(pool, publicacaoId, url) {
  if (!url) return false;
  try {
    const m = await req(url, { raw: true, timeout: 60000 });
    if (m.status !== 200 || !m.buf.length) throw new Error('HTTP ' + m.status);
    if (m.buf.length > TETO_MIDIA) throw new Error('acima do teto de 30 MB (' +
      Math.round(m.buf.length / 1048576) + ' MB)');
    await pool.query(`
      INSERT INTO creator.publicacao_midia (publicacao_id,mime,bytes,tamanho,origem_url,erro)
      VALUES ($1,$2,$3,$4,$5,NULL)
      ON CONFLICT (publicacao_id) DO UPDATE SET
        mime=EXCLUDED.mime, bytes=EXCLUDED.bytes, tamanho=EXCLUDED.tamanho,
        origem_url=EXCLUDED.origem_url, baixado_em=now(), erro=NULL`,
      [publicacaoId, m.headers['content-type'] || 'video/mp4', m.buf, m.buf.length, url]);
    await pool.query(`UPDATE creator.publicacao SET media_local='db' WHERE publicacao_id=$1`,
                     [publicacaoId]);
    return true;

  } catch (e) {
    // registra a falha em vez de sumir com ela: assim a tela consegue dizer POR QUE não toca
    await pool.query(`
      INSERT INTO creator.publicacao_midia (publicacao_id,origem_url,erro)
      VALUES ($1,$2,$3) ON CONFLICT (publicacao_id) DO UPDATE SET erro=EXCLUDED.erro`,
      [publicacaoId, url, e.message]).catch(() => {});
    return false;
  }
}

// Solta o peso do que já passou da validade. O que virou anúncio nunca é apagado — é
// justamente o arquivo que a Cells está usando em mídia paga.
async function limparMidia(pool) {
  const r = await pool.query(`
    DELETE FROM creator.publicacao_midia md
    USING creator.publicacao u
    WHERE u.publicacao_id = md.publicacao_id
      AND md.bytes IS NOT NULL
      AND md.baixado_em < now() - ($1 || ' days')::interval
      AND NOT coalesce(u.virou_anuncio, false)
    RETURNING md.publicacao_id`, [String(RETENCAO)]);
  if (r.rowCount) await pool.query(
    `UPDATE creator.publicacao SET media_local=NULL WHERE publicacao_id = ANY($1)`,
    [r.rows.map(x => x.publicacao_id)]);
  return r.rowCount;
}

// Busca UM post específico no Apify e guarda o vídeo. É o que o botão "buscar este vídeo"
// chama quando alguém quer assistir algo antigo, que o job automático não guardaria.
async function buscarVideoDe(pool, apifyToken, publicacaoId) {
  if (!apifyToken) throw new Error('APIFY_TOKEN ausente');
  const { rows } = await pool.query(
    `SELECT publicacao_id, permalink FROM creator.publicacao WHERE publicacao_id=$1`, [publicacaoId]);
  const p = rows[0];
  if (!p) throw new Error('publicação não encontrada');
  if (!p.permalink) throw new Error('esta publicação não tem link — não dá para buscar');

  const run = await req(`https://api.apify.com/v2/acts/apify~instagram-scraper/runs?token=${apifyToken}`,
    { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directUrls: [p.permalink], resultsType: 'posts', resultsLimit: 1,
                             addParentData: false }) });
  if (!run.data) throw new Error('Apify não devolveu run');
  const { id, defaultDatasetId } = run.data;

  let status = 'RUNNING';
  for (let i = 0; i < 16 && !['SUCCEEDED','FAILED','ABORTED','TIMED-OUT'].includes(status); i++) {
    await sleep(8000);
    status = (await req(`https://api.apify.com/v2/actor-runs/${id}?token=${apifyToken}`)).data?.status || status;
  }
  if (status !== 'SUCCEEDED') throw new Error('run do Apify terminou em ' + status);

  const itens = await req(
    `https://api.apify.com/v2/datasets/${defaultDatasetId}/items?token=${apifyToken}&format=json&clean=true`);
  const it = (itens || [])[0];
  if (!it || !it.videoUrl) throw new Error('o Apify não devolveu vídeo para este post');
  const ok = await guardarVideo(pool, p.publicacao_id, it.videoUrl);
  if (!ok) {
    const e = await pool.query(
      `SELECT erro FROM creator.publicacao_midia WHERE publicacao_id=$1`, [p.publicacao_id]);
    throw new Error(e.rows[0]?.erro || 'download falhou');
  }
  return { ok: true };
}

// ---------------------------------------------------------------- log
async function logJob(pool, nome, ok, detalhe, itens) {
  try {
    await pool.query(
      `INSERT INTO creator.job_log (job, sucesso, detalhe, itens) VALUES ($1,$2,$3,$4)`,
      [nome, ok, String(detalhe).slice(0, 2000), itens ?? null]);
  } catch (e) { console.error('[job_log]', e.message); }
}

// ---------------------------------------------------------------- 0. vendas
// ⚠️ ESTE JOB NÃO EXISTIA. `creator.venda` foi importada UMA vez, em 06/08/2026, por um script
// avulso, e nada mais a alimentava. Achado em 15/08:
//   · 3 pedidos de 10 a 13/08 (R$ 374,07) nunca entraram. Uma creator vende hoje e o portal
//     dela mostra zero — e o portal acabou de ser distribuído para creator.
//   · 4 pedidos cancelados e 3 `pending` continuavam contados como venda, R$ 833,46 que
//     viraria comissão paga sobre dinheiro que a Cells não tem.
// Os dois vêm do mesmo defeito: importar uma vez não é sincronizar. Pedido muda depois de
// criado — é cancelado, é reembolsado, sai do `pending`.
//
// Não usa a Shopify: `commerce.orders_enriched` já é alimentada pelo webhook e tem tudo.
// Um job que lê o banco da casa não tem rate limit, não tem token para expirar e não some
// quando o app custom é reinstalado.
//
// ⚠️ `subtotal_price` do Shopify JÁ É líquido do desconto (conferido em 15/08 no pedido
// #1051: subtotal 190,60 + total_discounts 16,57 = 207,17 de tabela). Por isso ele vai para
// `receita_liquida`. `receita_bruta` recebe subtotal + desconto, que é o que o nome promete —
// no import de 06/08 as duas colunas ficaram com o MESMO valor, e "bruta" mentia.
async function syncVendas(pool) {
  const cli = await pool.connect();
  try {
    // O casamento cupom↔pedido é o mesmo de creator.vw_venda: código principal OU um dos
    // códigos da lista. `coupon_codes_all` é array em 2.355 linhas e objeto em 1 — sem o
    // jsonb_typeof, essa única linha derruba a query inteira com "cannot extract elements".
    const { rows: [r] } = await cli.query(`
      WITH ped AS (
        SELECT o.order_id, o.created_at, o.subtotal_price, o.total_discounts,
               o.financial_status, o.cancelled_at, o.order_name, o.customer_id,
               c.cupom_id, c.parceiro_id,
               row_number() OVER (PARTITION BY o.order_id ORDER BY c.cupom_id) AS n
          FROM commerce.orders_enriched o
          JOIN creator.cupom c
            ON upper(coalesce(o.coupon_code_primary,'')) = upper(c.codigo)
            OR (jsonb_typeof(o.coupon_codes_all) = 'array' AND EXISTS (
                  SELECT 1 FROM jsonb_array_elements_text(o.coupon_codes_all) x
                   WHERE upper(x.value) = upper(c.codigo)))
      ),
      -- um pedido com dois cupons de creator ficaria com o valor contado duas vezes e as duas
      -- pessoas achariam que venderam. Fica com o primeiro; o conflito aparece em
      -- creator.vw_conflito_atribuicao, que existe para isso.
      unico AS (SELECT * FROM ped WHERE n = 1),
      novas AS (
        INSERT INTO creator.venda
          (parceiro_id, cupom_id, pedido_id, pedido_numero, pedido_em, atribuicao,
           receita_bruta, desconto, receita_liquida, situacao, cancelado_em,
           sincronizado_em, payload)
        SELECT u.parceiro_id, u.cupom_id, u.order_id::text,
               ltrim(u.order_name, '#'), u.created_at, 'cupom',
               coalesce(u.subtotal_price,0) + coalesce(u.total_discounts,0),
               coalesce(u.total_discounts,0), coalesce(u.subtotal_price,0),
               u.financial_status, u.cancelled_at, now(),
               jsonb_build_object('fonte','job:vendas')
          FROM unico u
         WHERE NOT EXISTS (SELECT 1 FROM creator.venda v WHERE v.pedido_id = u.order_id::text)
        RETURNING 1),
      -- o UPDATE é o motivo do job existir: sem ele, cancelamento nunca volta
      mudou AS (
        UPDATE creator.venda v
           SET situacao = u.financial_status, cancelado_em = u.cancelled_at,
               sincronizado_em = now()
          FROM unico u
         WHERE v.pedido_id = u.order_id::text
           AND (v.situacao IS DISTINCT FROM u.financial_status
             OR v.cancelado_em IS DISTINCT FROM u.cancelled_at)
        RETURNING 1)
      SELECT (SELECT count(*) FROM novas)::int AS novas,
             (SELECT count(*) FROM mudou)::int AS atualizados`);

    // quantos deixaram de valer — é o número que muda dinheiro, então vai para o log
    const { rows: [f] } = await cli.query(`
      SELECT count(*) FILTER (WHERE cancelado_em IS NOT NULL)::int AS cancelados,
             count(*) FILTER (WHERE coalesce(situacao,'paid') <> 'paid'
                                AND cancelado_em IS NULL)::int  AS nao_pagos
        FROM creator.venda WHERE atribuicao='cupom'`);
    return { novas: r.novas, atualizados: r.atualizados, ...f };
  } finally { cli.release(); }
}

// ------------------------------------------------------ 0b. ficha vinda do cadastro
// ⚠️ O DADO SEMPRE ESTEVE NO BANCO — o portal é que não olhava para ele.
// O formulário de inscrição (`creator.leads`) pergunta CPF, chave PIX e endereço completo, e
// 49 das 96 creators ativas responderam. `creator.parceiro` — a única tabela que o portal lê —
// tinha esses campos ZERADOS em 100% das linhas. Resultado: a creator abria "Meus dados", via
// tudo em branco e era convidada a digitar de novo o que ela já tinha digitado; e o painel de
// apuração dizia "sem PIX" para gente que informou PIX no dia da inscrição.
//
// Este job é a ponte, e ele é SINCRONIA, não import (a lição do `creator.venda`, 15/08):
// roda de hora em hora e conserta sozinho quem for aprovado depois, ou quem completar o
// formulário depois de aprovado.
//
// TRÊS REGRAS que o SQL abaixo cumpre, e cada uma existe por um motivo:
//
//  1. SÓ PREENCHE O QUE ESTÁ NULO **E NUNCA FOI MEXIDO POR GENTE**. As duas metades importam.
//     ⚠️ A primeira versão tinha só "está nulo", e isso era um defeito sério: NULO também é o
//     que sobra quando alguém APAGA de propósito. Testado em 17/08 — a creator apaga o
//     endereço e o PIX (mudou de casa, trocou de banco), salva com sucesso, e em até uma hora
//     o job traz o dado velho de volta. Sem erro, sem aviso. No PIX isso é dinheiro indo para
//     a chave errada. Agora o job consulta `creator.parceiro_edicao`: campo com edição humana
//     é território dela, o job não encosta nunca mais.
//  2. PIX e ENDEREÇO entram em BLOCO, do mesmo lead. Preenchendo campo a campo "o mais
//     recente que tiver valor", dava para casar `pix_tipo='cpf'` de um lead com a chave de
//     telefone de outro — erro que não aparece agora, aparece no dia do pagamento. O endereço
//     misturado seria pior: rua de um cadastro, cidade de outro, caixa perdida.
//  3. FORMATO CONFERIDO ANTES DE ESCREVER. Hoje os 51 CPFs têm 11 dígitos e as 51 chaves PIX
//     passam na validação do próprio servidor (medido em 16/08), mas o job vai rodar por anos
//     sobre um formulário público. Lixo no lead não pode virar a ficha de pagamento de alguém.
//
// O casamento lead↔parceiro é o mesmo de `creator.vw_endereco`: `lead_id` quando existe, senão
// o @. O `lead_id` primeiro importa — 10 pessoas têm mais de um lead, e quem trocou de @ só é
// encontrada por ele.
async function fichaDoCadastro(pool) {
  const { rows: [r] } = await pool.query(`
    WITH pares AS (
      SELECT p.parceiro_id, x.criado_em, (x.lead_id = p.lead_id) AS dele,
             -- ⚠️ leads guarda STRING VAZIA, não NULL (19 linhas hoje). Sem o nullif, ''
             -- conta como "preenchido" e o job grava vazio por cima de vazio para sempre.
             nullif(btrim(x.cpf),'')             AS cpf,
             nullif(btrim(x.pix_tipo),'')        AS pix_tipo,
             nullif(btrim(x.pix_chave),'')       AS pix_chave,
             nullif(btrim(x.end_cep),'')         AS end_cep,
             nullif(btrim(x.end_logradouro),'')  AS end_logradouro,
             nullif(btrim(x.end_numero),'')      AS end_numero,
             nullif(btrim(x.end_complemento),'') AS end_complemento,
             nullif(btrim(x.end_bairro),'')      AS end_bairro,
             nullif(btrim(x.end_cidade),'')      AS end_cidade,
             nullif(btrim(x.end_uf),'')          AS end_uf,
             nullif(btrim(x.end_aos_cuidados),'') AS end_aos_cuidados,
             nullif(btrim(x.email),'')           AS email,
             nullif(btrim(x.telefone_e164),'')   AS telefone_e164
        FROM creator.parceiro p
        JOIN creator.leads x
          ON x.lead_id = p.lead_id
          OR lower(regexp_replace(coalesce(x.instagram_handle,''),'^@','')) =
             lower(coalesce(p.instagram_handle,''))
       WHERE NOT p.arquivado
    ),
    -- CPF: só o que tem 11 dígitos. O dígito verificador quem confere é o servidor na hora
    -- de salvar; aqui o que interessa é não gravar "não tenho" no campo de CPF.
    doc AS (
      SELECT DISTINCT ON (parceiro_id) parceiro_id, regexp_replace(cpf,'\\D','','g') AS cpf
        FROM pares WHERE length(regexp_replace(cpf,'\\D','','g')) = 11
       ORDER BY parceiro_id, dele DESC, criado_em DESC
    ),
    -- PIX em bloco: tipo e chave do MESMO lead, e o tipo tem que ser um dos que o portal
    -- sabe mostrar — tipo desconhecido deixaria o <select> mudo e ela não conseguiria salvar.
    pix AS (
      SELECT DISTINCT ON (parceiro_id) parceiro_id, pix_tipo, pix_chave
        FROM pares
       WHERE pix_tipo IN ('cpf','cnpj','email','telefone','aleatoria') AND pix_chave IS NOT NULL
       ORDER BY parceiro_id, dele DESC, criado_em DESC
    ),
    -- endereço em bloco: exige CEP de 8 dígitos, rua e UF de verdade. Meio endereço não
    -- entrega encomenda e ainda apaga a sensação de que falta preencher.
    endr AS (
      SELECT DISTINCT ON (parceiro_id) parceiro_id,
             regexp_replace(end_cep,'\\D','','g') AS end_cep, end_logradouro, end_numero,
             end_complemento, end_bairro, end_cidade, upper(end_uf) AS end_uf, end_aos_cuidados
        FROM pares
       WHERE length(regexp_replace(end_cep,'\\D','','g')) = 8
         AND end_logradouro IS NOT NULL
         AND upper(end_uf) IN ('AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG',
                               'PA','PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO')
       ORDER BY parceiro_id, dele DESC, criado_em DESC
    ),
    -- ⚠️ O QUE GENTE JÁ MEXEU É INTOCÁVEL. (E nada de crase neste comentário: crase dentro de
    -- template literal encerra a string.) Uma linha em creator.parceiro_edicao que não seja
    -- deste job significa que uma pessoa decidiu o valor daquele campo — inclusive decidir
    -- que ele fica VAZIO. Agrupado por bloco porque é assim que o job escreve: quem editou o
    -- CEP mandou no endereço inteiro, e refazer só a cidade daria um endereço Frankenstein.
    tocado AS (
      SELECT parceiro_id,
             bool_or(campo IN ('cpf','cnpj'))                                AS doc,
             bool_or(campo LIKE 'pix\\_%')                                    AS pix,
             bool_or(campo LIKE 'end\\_%' AND campo <> 'end_aos_cuidados')    AS endereco,
             bool_or(campo = 'end_aos_cuidados')                             AS ac,
             bool_or(campo = 'email')                                        AS email,
             bool_or(campo = 'telefone_e164')                                AS tel
        FROM creator.parceiro_edicao WHERE por <> 'job:cadastro' GROUP BY 1
    ),
    con AS (
      SELECT parceiro_id,
             (array_agg(email ORDER BY dele DESC, criado_em DESC)
                FILTER (WHERE email ~ '^[^\\s@]+@[^\\s@]+\\.[a-zA-Z]{2,}$'))[1] AS email,
             (array_agg(telefone_e164 ORDER BY dele DESC, criado_em DESC)
                FILTER (WHERE telefone_e164 ~ '^\\+55\\d{10,11}$'))[1] AS telefone_e164
        FROM pares GROUP BY parceiro_id
    ),
    -- o que ESTÁ FALTANDO em cada ficha. NULL aqui = não mexe.
    alvo AS (
      SELECT p.parceiro_id,
             CASE WHEN p.cpf IS NULL AND p.cnpj IS NULL AND NOT coalesce(t.doc,false)
                  THEN d.cpf END AS cpf,
             CASE WHEN p.pix_tipo IS NULL AND p.pix_chave IS NULL AND NOT coalesce(t.pix,false)
                  THEN x.pix_tipo END AS pix_tipo,
             CASE WHEN p.pix_tipo IS NULL AND p.pix_chave IS NULL AND NOT coalesce(t.pix,false)
                  THEN x.pix_chave END AS pix_chave,
             CASE WHEN p.end_cep IS NULL AND p.end_logradouro IS NULL AND NOT coalesce(t.endereco,false)
                  THEN e.end_cep END AS end_cep,
             CASE WHEN p.end_cep IS NULL AND p.end_logradouro IS NULL AND NOT coalesce(t.endereco,false)
                  THEN e.end_logradouro END AS end_logradouro,
             CASE WHEN p.end_cep IS NULL AND p.end_logradouro IS NULL AND NOT coalesce(t.endereco,false)
                  THEN e.end_numero END AS end_numero,
             CASE WHEN p.end_cep IS NULL AND p.end_logradouro IS NULL AND NOT coalesce(t.endereco,false)
                  THEN e.end_complemento END AS end_complemento,
             CASE WHEN p.end_cep IS NULL AND p.end_logradouro IS NULL AND NOT coalesce(t.endereco,false)
                  THEN e.end_bairro END AS end_bairro,
             CASE WHEN p.end_cep IS NULL AND p.end_logradouro IS NULL AND NOT coalesce(t.endereco,false)
                  THEN e.end_cidade END AS end_cidade,
             CASE WHEN p.end_cep IS NULL AND p.end_logradouro IS NULL AND NOT coalesce(t.endereco,false)
                  THEN e.end_uf END AS end_uf,
             CASE WHEN p.end_aos_cuidados IS NULL AND NOT coalesce(t.ac,false)
                  THEN e.end_aos_cuidados END AS end_aos_cuidados,
             CASE WHEN p.email IS NULL AND NOT coalesce(t.email,false) THEN c.email END AS email,
             CASE WHEN p.telefone_e164 IS NULL AND NOT coalesce(t.tel,false)
                  THEN c.telefone_e164 END AS telefone_e164
        FROM creator.parceiro p
        LEFT JOIN doc d USING (parceiro_id)
        LEFT JOIN pix x USING (parceiro_id)
        LEFT JOIN endr e USING (parceiro_id)
        LEFT JOIN con c USING (parceiro_id)
        LEFT JOIN tocado t USING (parceiro_id)
       WHERE NOT p.arquivado
    ),
    falta AS (
      SELECT a.*, array_remove(ARRAY[
               CASE WHEN a.cpf IS NOT NULL THEN 'cpf' END,
               CASE WHEN a.pix_chave IS NOT NULL THEN 'pix' END,
               CASE WHEN a.end_cep IS NOT NULL THEN 'endereço' END,
               CASE WHEN a.end_aos_cuidados IS NOT NULL THEN 'a/c' END,
               CASE WHEN a.email IS NOT NULL THEN 'e-mail' END,
               CASE WHEN a.telefone_e164 IS NOT NULL THEN 'telefone' END], NULL) AS campos
        FROM alvo a
    ),
    upd AS (
      UPDATE creator.parceiro p
         SET cpf = coalesce(p.cpf, f.cpf),
             pix_tipo = coalesce(p.pix_tipo, f.pix_tipo),
             pix_chave = coalesce(p.pix_chave, f.pix_chave),
             end_cep = coalesce(p.end_cep, f.end_cep),
             end_logradouro = coalesce(p.end_logradouro, f.end_logradouro),
             end_numero = coalesce(p.end_numero, f.end_numero),
             end_complemento = coalesce(p.end_complemento, f.end_complemento),
             end_bairro = coalesce(p.end_bairro, f.end_bairro),
             end_cidade = coalesce(p.end_cidade, f.end_cidade),
             end_uf = coalesce(p.end_uf, f.end_uf),
             end_aos_cuidados = coalesce(p.end_aos_cuidados, f.end_aos_cuidados),
             email = coalesce(p.email, f.email),
             telefone_e164 = coalesce(p.telefone_e164, f.telefone_e164),
             atualizado_em = now()
        FROM falta f
       WHERE f.parceiro_id = p.parceiro_id AND cardinality(f.campos) > 0
      RETURNING p.parceiro_id),
    -- uma linha de rastro por pessoa, não uma por campo: o que a creator vai perguntar é
    -- "de onde saiu meu PIX?", e a resposta é "do seu cadastro", não treze linhas.
    rastro AS (
      INSERT INTO creator.parceiro_edicao (parceiro_id, campo, valor_antigo, valor_novo, por)
      SELECT f.parceiro_id, 'ficha_do_cadastro', NULL,
             array_to_string(f.campos, ', '), 'job:cadastro'
        FROM falta f WHERE cardinality(f.campos) > 0
      RETURNING 1)
    SELECT (SELECT count(*) FROM upd)::int AS fichas,
           (SELECT count(*) FROM rastro)::int AS rastros`);

  // quantas ainda ficam sem como receber — é o número que trava pagamento, então vai para o
  // log e envelhece à vista, em vez de esperar alguém abrir a tela de apuração e descobrir.
  const { rows: [f] } = await pool.query(`
    SELECT count(*) FILTER (WHERE pix_chave IS NULL)::int AS sem_pix,
           count(*) FILTER (WHERE cpf IS NULL AND cnpj IS NULL)::int AS sem_doc,
           count(*) FILTER (WHERE end_cep IS NULL)::int AS sem_endereco
      FROM creator.parceiro WHERE NOT arquivado AND status = 'ativo'`);
  return { fichas: r.fichas, ...f };
}

// ---------------------------------------------------------------- 1. /tags
// Incremental: só grava o que ainda não existe (ON CONFLICT no ig_media_id), e para de paginar
// assim que bate numa página inteira já conhecida. Métrica sempre vira linha nova — curtida
// cresce por semanas e a curva importa.
const tipoDe = t => t.media_product_type === 'REELS' ? 'reels'
  : t.media_type === 'CAROUSEL_ALBUM' ? 'carrossel'
  : t.media_type === 'VIDEO' ? 'feed_video' : 'feed_imagem';

// ⚠️ MEDIDO EM 09/08: `limit=50` no /tags passou a devolver "Please reduce the amount of data
// you're asking for". Não foi o token — o ANTIGO dá o mesmo erro, então é limite da Meta que
// apertou. O corte fica entre 15 e 20 (15 passa, 20 não). Uso 12 para ter folga, porque o custo
// da chamada varia com o tamanho da legenda de cada post e o limite pode apertar de novo.
const LIMITE_TAGS = +process.env.LIMITE_TAGS || 12;

async function syncTags(pool, token) {
  if (!token) throw new Error('META_TOKEN ausente');
  const campos = 'id,username,timestamp,media_type,media_product_type,permalink,caption,like_count,comments_count';
  let limite = LIMITE_TAGS;
  let url = `https://graph.facebook.com/${GRAPH}/${IG_ID}/tags?fields=${campos}&limit=${limite}` +
            `&access_token=${encodeURIComponent(token)}`;
  let novas = 0, vistas = 0, paginas = 0, metricas = 0;

  while (url && paginas < 60) {
    let d = await req(url);
    // se a Meta apertar mais, corta a página pela metade e tenta de novo em vez de morrer.
    // Falhar aqui significa a coleta de marcações parar — que é o coração do painel.
    for (let tent = 0; tent < 3 && d.error && /reduce the amount of data/i.test(d.error.message || ''); tent++) {
      limite = Math.max(3, Math.floor(limite / 2));
      url = url.replace(/([?&]limit=)\d+/, '$1' + limite);
      console.error('[tags] Meta pediu menos dado — caindo para limit=' + limite);
      d = await req(url);
    }
    if (d.error) throw new Error(d.error.message);
    const itens = d.data || [];
    if (!itens.length) break;
    let novasNaPagina = 0;

    for (const t of itens) {
      vistas++;
      const r = await pool.query(`
        INSERT INTO creator.publicacao
          (ig_media_id,instagram_handle,tipo,publicado_em,permalink,legenda,fonte,payload)
        VALUES ($1,$2,$3,$4,$5,$6,'tags_api',$7)
        ON CONFLICT (ig_media_id) WHERE ig_media_id IS NOT NULL DO NOTHING
        RETURNING publicacao_id`,
        [t.id, (t.username || '').toLowerCase(), tipoDe(t), t.timestamp, t.permalink,
         (t.caption || '').slice(0, 4000), t]);
      if (r.rows[0]) { novas++; novasNaPagina++; }

      const id = r.rows[0]?.publicacao_id ?? (await pool.query(
        `SELECT publicacao_id FROM creator.publicacao WHERE ig_media_id=$1`, [t.id])).rows[0]?.publicacao_id;
      if (id) {
        const m = await pool.query(`
          INSERT INTO creator.publicacao_metrica (publicacao_id,coletado_em,curtidas,comentarios,fonte)
          VALUES ($1,current_date,$2,$3,'tags_api')
          ON CONFLICT (publicacao_id,coletado_em,fonte) DO UPDATE
            SET curtidas=EXCLUDED.curtidas, comentarios=EXCLUDED.comentarios
          RETURNING metrica_id`, [id, t.like_count ?? null, t.comments_count ?? null]);
        if (m.rows[0]) metricas++;
      }
    }
    paginas++;
    // página inteira conhecida = alcançamos o que já tínhamos. O resto é passado.
    if (novasNaPagina === 0 && paginas > 1) break;
    url = d.paging?.next || null;
  }

  await pool.query(`UPDATE creator.publicacao pu SET parceiro_id=pa.parceiro_id
    FROM creator.parceiro pa WHERE pu.parceiro_id IS NULL
      AND lower(pu.instagram_handle)=lower(pa.instagram_handle)`);

  return { novas, vistas, paginas, metricas };
}

// ---------------------------------------------------------------- 1b. cadastros -> fila
// creator.leads é a entrada crua (webhook das LPs). creator.parceiro é quem entrou na fila de
// curadoria. Este job faz a ponte: todo cadastro COMPLETO com @ vira um candidato pendente.
// Idempotente por handle — rodar de novo não duplica.
// ---------------------------------------------------------------- 0b. obrigado pelo registro
// Dispara UMA vez por pessoa, quando ela acabou de se cadastrar.
//
// ⚠️ AS DUAS GUARDAS AQUI EXISTEM PARA NÃO DISPARAR EM MASSA. Este job varre TODO parceiro,
// não só os novos. Sem elas, a primeira rodada mandaria e-mail para as 51 pessoas que já estão
// na base há semanas — gente que se cadastrou em julho receberia "obrigado pelo registro" hoje.
//   1. só quem se cadastrou nas últimas 48h;
//   2. só quem nunca recebeu e-mail de cadastro (creator.email_log).
const JANELA_REGISTRO_H = 48;

// ⚠️ TERCEIRA GUARDA, e a que mais importa: `REGISTRO_DESDE`.
// Quando este recurso subiu, JÁ HAVIA 10 pessoas cadastradas nas últimas 48h. Sem um corte,
// a primeira rodada mandaria "obrigado pelo seu registro" para elas — gente que se cadastrou
// antes do e-mail existir, recebendo um agradecimento com dois dias de atraso.
// Com o corte, só quem se cadastra DEPOIS da data recebe. Sem a variável definida o job não
// manda nada: melhor um recurso desligado do que e-mail inesperado para pessoa real.
const REGISTRO_DESDE = process.env.REGISTRO_DESDE || '';

async function avisarRegistro(pool, enviar) {
  if (typeof enviar !== 'function') return { avisados: 0, motivo: 'sem canal de e-mail' };
  if (!REGISTRO_DESDE) return { avisados: 0, motivo: 'REGISTRO_DESDE não definido — desligado' };
  const { rows } = await pool.query(`
    SELECT p.parceiro_id, p.nome, p.email, p.instagram_handle, l.sexo
    FROM creator.parceiro p
    LEFT JOIN creator.leads l ON l.lead_id = p.lead_id
    WHERE p.email IS NOT NULL AND p.email <> ''
      AND p.criado_em > greatest($1::timestamptz, now() - interval '${JANELA_REGISTRO_H} hours')
      AND NOT p.arquivado
      -- só ENVIO BEM-SUCEDIDO bloqueia. Se a primeira tentativa falhou (Klaviyo fora do ar,
      -- e-mail inválido), a pessoa tem que entrar na próxima rodada — senão uma falha
      -- momentânea deixa alguém sem o e-mail para sempre, em silêncio.
      AND NOT EXISTS (SELECT 1 FROM creator.email_log el
                       WHERE el.parceiro_id = p.parceiro_id AND el.tipo = 'cadastro'
                         AND el.estado = 'evento_enviado')
    LIMIT 25`, [REGISTRO_DESDE]);
  let n = 0;
  for (const p of rows) {
    try {
      const props = await enviar({ email: p.email, nome: p.nome, instagram: p.instagram_handle,
                                   sexo: p.sexo });
      await pool.query(`
        INSERT INTO creator.email_log (parceiro_id,para,assunto,tipo,estado,payload)
        VALUES ($1,$2,'Creator Cadastrado','cadastro','evento_enviado',$3)`,
        [p.parceiro_id, p.email, props]);
      n++;
    } catch (e) {
      // grava a falha: sem isso a pessoa fica fora do e-mail e ninguém fica sabendo
      await pool.query(`
        INSERT INTO creator.email_log (parceiro_id,para,assunto,tipo,estado,detalhe)
        VALUES ($1,$2,'Creator Cadastrado','cadastro','falhou',$3)`,
        [p.parceiro_id, p.email, e.message]).catch(() => {});
      console.error('[registro]', p.email, e.message);
    }
  }
  return { avisados: n, candidatos: rows.length };
}

async function syncCadastros(pool, token, aoRegistrar) {
  const r = await pool.query(`
    INSERT INTO creator.parceiro (tipo,status,lead_id,nome,email,telefone_e164,instagram_handle,criado_em)
    SELECT 'creator','pendente', v.lead_id, v.nome, v.email, v.telefone_e164,
           lower(regexp_replace(v.instagram_handle,'^@','')), v.data_cadastro
    FROM creator.vw_cadastro v
    WHERE coalesce(v.instagram_handle,'') <> ''
      AND NOT EXISTS (
        SELECT 1 FROM creator.parceiro p
        WHERE lower(p.instagram_handle) = lower(regexp_replace(v.instagram_handle,'^@','')))
    RETURNING parceiro_id, instagram_handle`);

  // slug do link nasce junto com o parceiro. Sem isso a ficha abre com "(sem slug)" e o
  // botão de copiar link não serve para nada — foi o que aconteceu com quem entrou depois
  // da geração inicial.
  await pool.query(`
    UPDATE creator.parceiro p SET utm_slug = b.s
    FROM (SELECT parceiro_id,
                 lower(regexp_replace(coalesce(nullif(instagram_handle,''), nome),'[^a-zA-Z0-9]','','g')) s
          FROM creator.parceiro WHERE utm_slug IS NULL) b
    WHERE p.parceiro_id = b.parceiro_id AND b.s <> ''
      AND NOT EXISTS (SELECT 1 FROM creator.parceiro x WHERE x.utm_slug = b.s)`);

  // liga o que já foi publicado por essa pessoa antes de ela se cadastrar
  await pool.query(`UPDATE creator.publicacao pu SET parceiro_id=pa.parceiro_id
    FROM creator.parceiro pa WHERE pu.parceiro_id IS NULL
      AND lower(pu.instagram_handle)=lower(pa.instagram_handle)`);
  await pool.query(`UPDATE creator.perfil_snapshot s SET parceiro_id=pa.parceiro_id
    FROM creator.parceiro pa WHERE s.parceiro_id IS NULL
      AND lower(s.instagram_handle)=lower(pa.instagram_handle)`);

  // Enriquecer AGORA, não no ciclo semanal. Candidato que chega sem seguidores e sem
  // engajamento obriga a abrir o Instagram na mão — que é exatamente o que a fila existe
  // para evitar. São poucos por vez, então cabe no mesmo job.
  // Pega TODO parceiro sem nenhum snapshot — não só os que acabaram de entrar. Assim a fila
  // se conserta sozinha se um enriquecimento falhar ou se alguém for inserido por fora.
  let enriquecidos = 0, indisponiveis = 0;
  if (token) {
    const faltando = await pool.query(`
      SELECT lower(instagram_handle) AS instagram_handle FROM creator.parceiro p
      WHERE instagram_handle IS NOT NULL AND NOT p.arquivado
        AND NOT EXISTS (SELECT 1 FROM creator.perfil_snapshot s
                        WHERE lower(s.instagram_handle)=lower(p.instagram_handle))
      LIMIT 40`);
    for (const { instagram_handle: h } of faltando.rows) {
      try {
        const p = await perfilDe(token, h);
        if (p) { await salvarPerfil(pool, p); enriquecidos++; }
        else {
          // Perfil pessoal ou privado: a Meta não expõe e NUNCA vai expor enquanto continuar
          // assim. Grava um marcador para a fila mostrar "perfil pessoal" em vez de campo vazio,
          // e para o job parar de tentar de hora em hora até o fim dos tempos.
          await pool.query(`
            INSERT INTO creator.perfil_snapshot (instagram_handle, coletado_em, fonte, payload)
            VALUES ($1, current_date, 'indisponivel', $2)
            ON CONFLICT (lower(instagram_handle), coletado_em) DO NOTHING`,
            [h, { motivo: 'perfil pessoal ou privado — business_discovery não retorna' }]);
          indisponiveis++;
        }
      } catch (e) { console.error('[cadastro/enriquecer]', h, e.message); }
      await sleep(250);
    }
    await pool.query(`UPDATE creator.perfil_snapshot s SET parceiro_id=pa.parceiro_id
      FROM creator.parceiro pa WHERE s.parceiro_id IS NULL
        AND lower(s.instagram_handle)=lower(pa.instagram_handle)`);
  }

  // "obrigado pelo registro" — por último, e só para quem acabou de entrar (ver as guardas
  // em avisarRegistro). Falha de e-mail não pode derrubar o sync do cadastro.
  let registro = { avisados: 0 };
  try { registro = await avisarRegistro(pool, aoRegistrar); }
  catch (e) { console.error('[registro]', e.message); registro = { avisados: 0, erro: e.message }; }

  return { novos: r.rowCount, enriquecidos, indisponiveis, avisados: registro.avisados,
           handles: r.rows.map(x => x.instagram_handle) };
}

// ---------------------------------------------------------------- 2. business_discovery
// Engajamento = média por post sobre os últimos 12. NÃO é janela de 30 dias — quem parou de
// postar continua tendo número, e a atividade real fica em posts_30d / ultimo_post.
async function perfilDe(token, handle) {
  const f = `business_discovery.username(${handle}){followers_count,media_count,name,biography,` +
            `media.limit(12){timestamp,media_type,media_product_type,like_count,comments_count}}`;
  const url = `https://graph.facebook.com/${GRAPH}/${IG_ID}?fields=${encodeURIComponent(f)}` +
              `&access_token=${encodeURIComponent(token)}`;
  const r = await req(url);
  if (r.error || !r.business_discovery) return null;   // perfil pessoal/privado — limite da Meta
  const bd = r.business_discovery, m = (bd.media && bd.media.data) || [];
  const seg = bd.followers_count || 0;
  const lk = m.reduce((a, x) => a + (x.like_count || 0), 0);
  const cm = m.reduce((a, x) => a + (x.comments_count || 0), 0);
  const t = x => new Date(x.timestamp).getTime();
  const d30 = Date.now() - 30 * 864e5, d90 = Date.now() - 90 * 864e5;
  return {
    handle, nome: bd.name || null, bio: (bd.biography || '').slice(0, 300),
    seguidores: seg, total_posts: bd.media_count || 0,
    eng: (m.length && seg) ? +((lk + cm) / m.length / seg * 100).toFixed(2) : null,
    base_calculo: m.length,
    likes_medios: m.length ? Math.round(lk / m.length) : 0,
    coment_medios: m.length ? Math.round(cm / m.length) : 0,
    posts_30d: m.filter(x => t(x) >= d30).length,
    posts_90d: m.filter(x => t(x) >= d90).length,
    ultimo_post: m.length ? m.map(x => x.timestamp).sort().pop().slice(0, 10) : null,
  };
}

async function salvarPerfil(pool, p) {
  await pool.query(`
    INSERT INTO creator.perfil_snapshot
      (instagram_handle,coletado_em,seguidores,total_posts,posts_30d,posts_90d,engajamento_pct,
       likes_medios,coment_medios,base_calculo,ultimo_post,nome,bio,fonte,payload)
    VALUES ($1,current_date,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'business_discovery',$13)
    ON CONFLICT (lower(instagram_handle),coletado_em) DO UPDATE SET
      seguidores=EXCLUDED.seguidores, total_posts=EXCLUDED.total_posts,
      posts_30d=EXCLUDED.posts_30d, posts_90d=EXCLUDED.posts_90d,
      engajamento_pct=EXCLUDED.engajamento_pct, likes_medios=EXCLUDED.likes_medios,
      coment_medios=EXCLUDED.coment_medios, base_calculo=EXCLUDED.base_calculo,
      ultimo_post=EXCLUDED.ultimo_post, nome=EXCLUDED.nome, bio=EXCLUDED.bio, payload=EXCLUDED.payload`,
    [p.handle, p.seguidores, p.total_posts, p.posts_30d, p.posts_90d, p.eng,
     p.likes_medios, p.coment_medios, p.base_calculo, p.ultimo_post, p.nome, p.bio, p]);
}

async function syncPerfis(pool, token) {
  if (!token) throw new Error('META_TOKEN ausente');
  // prioriza parceiro; depois quem já marcou a Cells. Snapshot de hoje já feito é pulado.
  const { rows } = await pool.query(`
    SELECT h FROM (
      SELECT lower(instagram_handle) h FROM creator.parceiro WHERE instagram_handle IS NOT NULL
      UNION
      SELECT lower(instagram_handle) FROM creator.publicacao
    ) x
    WHERE NOT EXISTS (
      SELECT 1 FROM creator.perfil_snapshot s
      WHERE lower(s.instagram_handle)=x.h AND s.coletado_em=current_date)`);

  let ok = 0, sem = 0;
  for (const { h } of rows) {
    try {
      const p = await perfilDe(token, h);
      if (!p) { sem++; continue; }
      await salvarPerfil(pool, p); ok++;
    } catch (e) { console.error('[perfil]', h, e.message); sem++; }
    await sleep(250);
  }
  return { atualizados: ok, sem_dados: sem, candidatos: rows.length };
}

// ---------------------------------------------------------------- 3. Apify (views de reels)
// Assíncrono com polling. NUNCA run-sync: estoura em 300s.
//
// ── CADÊNCIA POR IDADE (10/08/2026) ───────────────────────────────────────────
// O actor cobra POR RESULTADO (US$ 0,0023 no plano atual), então o que custa é quantos reels
// entram na rodada — não quantas rodadas. A regra antiga jogava TODO reel em TODA rodada, o
// que era caro e impreciso ao mesmo tempo: reel de um ano atrás, cujo número não muda mais,
// pagava o mesmo que o reel de ontem, que é justamente o que anda.
//
// Agora o job roda DIÁRIO e só pega quem está vencido, em três degraus (desenho do Gabriel):
//   nunca coletado      → pega já. É a única janela em que a URL do vídeo ainda vive.
//   menos de 7 dias     → todo dia. É a semana em que a view praticamente toda acontece.
//   de 7 a 30 dias      → a cada 7 dias. Ainda anda, mas devagar.
//   mais de 30 dias     → a cada 30 dias. Só para o histórico não congelar.
//
// ⚠️ E um vazamento que morreu junto: a regra antiga também puxava todo reel SEM VÍDEO
// guardado. Só que 63 dos 103 são velhos demais para baixar (JANELA_AUTO), então eles eram
// re-scrapeados para sempre e o download nunca era nem tentado — 61% de cada rodada, no lixo.
// Reel marcado como anúncio continua vindo, porque aí o download vale: um scrape novo devolve
// uma URL de vídeo nova, e é assim que se recupera a mídia de um post antigo.
// Os degraus. Cada par é (até que idade, de quantos em quantos dias recoleta).
const FAIXAS = [
  [+process.env.APIFY_D1 ||  7, +process.env.APIFY_P1 ||  1],   // < 7 dias  → diário
  [+process.env.APIFY_D2 || 30, +process.env.APIFY_P2 ||  7],   // 7 a 30    → semanal
  [Infinity,                    +process.env.APIFY_P3 || 30],   // > 30      → mensal
];

// Vira o OR do WHERE. A faixa é fechada à esquerda pela anterior, então cada reel cai em
// exatamente uma — sem sobreposição, sem buraco.
function condicaoFaixas() {
  let piso = 0;
  return FAIXAS.map(([teto, passo]) => {
    const idadeMin = `u.publicado_em::date <= current_date - ${piso}`;
    const idadeMax = teto === Infinity ? '' : ` AND u.publicado_em::date > current_date - ${teto}`;
    piso = teto === Infinity ? piso : teto;
    return `(${idadeMin}${idadeMax} AND ult.em <= current_date - ${passo})`;
  }).join('\n        OR ');
}

async function syncApify(pool, apifyToken, limite = +process.env.APIFY_LIMITE || 120) {
  if (!apifyToken) throw new Error('APIFY_TOKEN ausente');
  // Quem ainda não tem o vídeo guardado vem PRIMEIRO: a métrica desse reel pode até estar
  // fresca, mas sem o arquivo o player não toca, e a URL de hoje é a única chance de baixar.
  const { rows } = await pool.query(`
    WITH ult AS (
      SELECT publicacao_id, max(coletado_em) AS em
      FROM creator.publicacao_metrica WHERE fonte='apify' GROUP BY 1)
    SELECT u.publicacao_id, u.permalink,
           EXISTS (SELECT 1 FROM creator.publicacao_midia md
                   WHERE md.publicacao_id=u.publicacao_id AND md.bytes IS NOT NULL) AS tem_bytes,
           (u.publicado_em::date >= current_date - ${JANELA_AUTO}
            OR coalesce(u.virou_anuncio,false)) AS vale_guardar
    FROM creator.publicacao u
    LEFT JOIN ult ON ult.publicacao_id = u.publicacao_id
    WHERE u.tipo='reels' AND u.permalink IS NOT NULL
      AND (
        ult.em IS NULL
        OR ${condicaoFaixas()}
        OR (coalesce(u.virou_anuncio,false)
            AND NOT EXISTS (SELECT 1 FROM creator.publicacao_midia md
                            WHERE md.publicacao_id=u.publicacao_id AND md.bytes IS NOT NULL))
      )
    ORDER BY tem_bytes, u.publicado_em DESC LIMIT $1`, [limite]);
  if (!rows.length) return { pendentes: 0, coletados: 0, nada_vencido: true };

  const run = await req(`https://api.apify.com/v2/acts/apify~instagram-scraper/runs?token=${apifyToken}`,
    { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directUrls: rows.map(r => r.permalink),
                             resultsType: 'posts', resultsLimit: rows.length, addParentData: false }) });
  if (!run.data) throw new Error('Apify não devolveu run');
  const { id, defaultDatasetId } = run.data;

  // 80 × 15s = 20 min de teto. Com 120 URLs o run demora mais que com 40; se o polling estourar
  // antes, o job joga fora um resultado que o Apify já cobrou.
  let status = 'RUNNING';
  for (let i = 0; i < 80 && !['SUCCEEDED','FAILED','ABORTED','TIMED-OUT'].includes(status); i++) {
    await sleep(15000);
    status = (await req(`https://api.apify.com/v2/actor-runs/${id}?token=${apifyToken}`)).data?.status || status;
  }
  if (status !== 'SUCCEEDED') throw new Error('run do Apify terminou em ' + status);

  const itens = await req(
    `https://api.apify.com/v2/datasets/${defaultDatasetId}/items?token=${apifyToken}&format=json&clean=true`);
  // O Apify devolve -1 quando o post esconde curtidas. Guardar -1 corromperia qualquer soma —
  // vira NULL, que é o que "não sei" significa no banco.
  const nn = v => (v == null || v < 0) ? null : v;
  const porCodigo = new Map();
  for (const it of (itens || [])) if (it.shortCode) porCodigo.set(it.shortCode, it);

  let n = 0, videos = 0, sumiram = 0;
  for (const r of rows) {
    const cod = (r.permalink.match(/\/(?:reel|p|tv)\/([^/?]+)/) || [])[1];
    const it = cod && porCodigo.get(cod);
    if (!it) {
      // O post não voltou — apagado, fechado, ou o actor engasgou. Sem marcar a tentativa, a
      // cadência lê "nunca coletado" e re-tenta TODO DIA para sempre: o mesmo vazamento que a
      // regra por idade acabou de matar. A linha vai com métrica NULL, que já é como o banco
      // escreve "não sei" — não entra em soma nem em reels_medidos — e com payload NULL, para
      // não competir com a linha boa na busca de capa/vídeo das Menções.
      await pool.query(`
        INSERT INTO creator.publicacao_metrica (publicacao_id,coletado_em,fonte)
        VALUES ($1,current_date,'apify')
        ON CONFLICT (publicacao_id,coletado_em,fonte) DO NOTHING`, [r.publicacao_id]);
      sumiram++;
      continue;
    }
    await pool.query(`
      INSERT INTO creator.publicacao_metrica
        (publicacao_id,coletado_em,curtidas,comentarios,visualizacoes,reproducoes,fonte,payload)
      VALUES ($1,current_date,$2,$3,$4,$5,'apify',$6)
      ON CONFLICT (publicacao_id,coletado_em,fonte) DO UPDATE SET
        curtidas=EXCLUDED.curtidas, comentarios=EXCLUDED.comentarios,
        visualizacoes=EXCLUDED.visualizacoes, reproducoes=EXCLUDED.reproducoes`,
      [r.publicacao_id, nn(it.likesCount), nn(it.commentsCount),
       nn(it.videoViewCount), nn(it.videoPlayCount), it]);
    n++;
    // baixar AGORA: daqui a dois dias essa URL não existe mais
    if (it.videoUrl && !r.tem_bytes && r.vale_guardar
        && await guardarVideo(pool, r.publicacao_id, it.videoUrl)) videos++;
  }
  const apagados = await limparMidia(pool).catch(() => 0);
  return { pendentes: rows.length, coletados: n, nao_voltaram: sumiram,
           videos_baixados: videos, midia_expirada: apagados,
           custo_usd: +(rows.length * 0.0023).toFixed(4) };
}

// ---------------------------------------------------------------- 4. story mention (webhook)
// A mídia do story morre em 24h no CDN da Meta. Baixar AGORA ou perder para sempre.
//
// O webhook NÃO manda o @: manda o IGSID, um número por conta (753601600755217). Gravado cru,
// ele não casa com nenhum `parceiro.instagram_handle` e o story fica órfão — foi o que
// aconteceu no primeiro story real, em 11/08. A Graph resolve isso num GET.
// Se falhar, guarda o número mesmo: perder o story inteiro por causa do nome seria pior.
// ⚠️ O META_TOKEN (system user) NÃO resolve IGSID — devolve "(#100) The page is not linked to
// an Instagram account". Só o token da PÁGINA resolve. Ele é derivado do system user uma vez
// e fica em memória; se o processo reinicia, deriva de novo.
let _pageTok = null;
async function tokenDaPagina(token) {
  if (_pageTok) return _pageTok;
  if (!token) return null;
  try {
    const d = await req(`https://graph.facebook.com/v21.0/me/accounts?fields=access_token&access_token=${token}`);
    _pageTok = d?.data?.[0]?.access_token || null;
  } catch { _pageTok = null; }
  return _pageTok;
}

async function handleDoIGSID(id, token) {
  if (!id || !/^\d+$/.test(String(id))) return null;
  const pt = await tokenDaPagina(token);
  if (!pt) return null;
  try {
    const d = await req(`https://graph.facebook.com/v21.0/${id}?fields=username&access_token=${pt}`);
    return d && d.username ? String(d.username).toLowerCase() : null;
  } catch { return null; }
}

async function guardarStory(pool, { handle, mediaUrl, ts, storyId, payload }, token) {
  // Se veio número, tenta virar @. Não conseguindo, segue com o número — story órfão ainda é
  // story, e dá para casar depois; story perdido não volta.
  if (/^\d+$/.test(String(handle || ''))) {
    handle = (await handleDoIGSID(handle, token)) || handle;
  }
  const r = await pool.query(`
    INSERT INTO creator.publicacao
      (ig_media_id,instagram_handle,tipo,publicado_em,permalink,fonte,payload)
    VALUES ($1,$2,'story',$3,$4,'webhook_story',$5)
    ON CONFLICT (ig_media_id) WHERE ig_media_id IS NOT NULL DO NOTHING
    RETURNING publicacao_id`,
    [storyId || null, (handle || '').toLowerCase(), ts || new Date().toISOString(), null, payload]);
  if (!r.rows[0]) return null;
  const id = r.rows[0].publicacao_id;

  await pool.query(`UPDATE creator.publicacao pu SET parceiro_id=pa.parceiro_id
    FROM creator.parceiro pa WHERE pu.publicacao_id=$1
      AND lower(pu.instagram_handle)=lower(pa.instagram_handle)`, [id]);

  if (mediaUrl) {
    try {
      // ⚠️ TRÊS coisas, todas descobertas no primeiro story real (11/08), e todas silenciosas:
      //
      // 1. O 302 NÃO era redirect para o arquivo. O lookaside manda para
      //    facebook.com/unsupportedbrowser porque o Node não envia User-Agent. Com UA de
      //    browser o CDN responde direto. Era ISSO o "HTTP 302" — não expiração, não token.
      // 2. Seguir redirect sem olhar o content-type grava a PÁGINA DO FACEBOOK como se fosse o
      //    story: 48 KB de HTML com bytes salvos e erro NULL, ou seja, defeito disfarçado de
      //    sucesso. Só grava image/* ou video/*.
      // 3. A URL assinada morre em MINUTOS, não em 24h: capturada 03:07, às 03:14 já dava
      //    "Resource not available". Por isso o download é aqui, síncrono, na chegada do
      //    webhook — não existe reprocessar depois.
      const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
               + '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';
      const puxa = u => req(u, { raw: true, timeout: 30000, headers: { 'user-agent': UA } });
      let m = await puxa(mediaUrl);
      for (let salto = 0; salto < 5 && m.status >= 300 && m.status < 400 && m.headers.location; salto++) {
        m = await puxa(new URL(m.headers.location, mediaUrl).href);
      }
      const tipo = m.headers['content-type'] || '';
      if (m.status === 200 && m.buf.length && !/^(image|video)\//.test(tipo)) {
        throw new Error('veio ' + tipo.split(';')[0] + ' (' + m.buf.length + 'B), nao midia');
      }
      if (m.status === 200 && m.buf.length) {
        await pool.query(`
          INSERT INTO creator.publicacao_midia (publicacao_id,mime,bytes,tamanho,origem_url)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT (publicacao_id) DO NOTHING`,
          [id, m.headers['content-type'] || null, m.buf, m.buf.length, mediaUrl]);
        await pool.query(`UPDATE creator.publicacao SET media_local='db' WHERE publicacao_id=$1`, [id]);
      } else throw new Error('HTTP ' + m.status);
    } catch (e) {
      await pool.query(`
        INSERT INTO creator.publicacao_midia (publicacao_id,origem_url,erro)
        VALUES ($1,$2,$3) ON CONFLICT (publicacao_id) DO NOTHING`,
        [id, mediaUrl, e.message]);
      console.error('[story midia]', e.message);
    }
  }
  return id;
}

// Extrai story mentions do payload do webhook `messages` da Meta.
function extrairStories(body) {
  const out = [];
  for (const e of (body.entry || [])) {
    for (const m of (e.messaging || [])) {
      const anexos = m.message?.attachments || [];
      for (const a of anexos) {
        if (a.type !== 'story_mention') continue;
        out.push({
          handle: m.sender?.username || m.sender?.id || '',
          mediaUrl: a.payload?.url || null,
          ts: m.timestamp ? new Date(+m.timestamp).toISOString() : null,
          storyId: m.message?.mid || null,
          payload: m,
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- DM do Instagram
// O webhook `messages` já chega aqui desde sempre — o extrairStories só olha anexos de
// story_mention, então toda DM de texto atravessava o laço e sumia. Estas duas funções
// aproveitam o que já chega e alimentam a tela de follow-up do painel jarvis.
//
// O Gabriel autorizou persistir o conteúdo em 09/08. O texto fica em coluna própria
// (`ultima_msg_texto`), separada dos metadados, para que revogar essa decisão seja
// um UPDATE numa coluna e não uma migração.

// @cellsoficial é o handle real da conta (verificado na Graph API em 09/08), não um
// palpite de fallback. O sinal que decide é o is_echo da Meta; isto é só reforço.
const EU_IG = (process.env.IG_HANDLE || 'cellsoficial').toLowerCase();

function extrairMensagens(body) {
  const out = [];
  for (const e of (body.entry || [])) {
    for (const m of (e.messaging || [])) {
      if (!m.message || m.message.is_echo === undefined && !m.message.mid) continue;
      const anexos = m.message.attachments || [];
      // story_mention continua sendo assunto do extrairStories; aqui é conversa
      if (anexos.length && anexos.every(a => a.type === 'story_mention')) continue;
      out.push({
        conversa: m.sender?.id && m.recipient?.id
          ? [m.sender.id, m.recipient.id].sort().join(':') : (m.message.mid || null),
        remetente: m.sender?.username || m.sender?.id || '',
        texto: (m.message.text || '').slice(0, 2000),
        tipo: anexos.length ? (anexos[0].type || 'anexo') : 'texto',
        ts: m.timestamp ? new Date(+m.timestamp).toISOString() : null,
        eco: !!m.message.is_echo,
      });
    }
  }
  return out;
}

// `respondido` = a última mensagem foi NOSSA. O sinal autoritativo é o `is_echo` da Meta;
// a comparação com o handle é só um segundo par de olhos para payload sem is_echo.
//
// O WHERE do DO UPDATE é a parte que importa e não é decoração:
// a Meta RE-ENTREGA e NÃO garante ordem. Sem ele, este cenário apaga gente da tela —
//   09:50 echo nosso · 10:00 a pessoa escreve (vira pendente) · 10:07 a Meta re-entrega
//   o echo das 09:50 → a linha volta no tempo e `respondido` vira true → a pessoa some.
// Que é exatamente o modo de falha que a tela de follow-up existe para evitar.
// Com o WHERE, entrega repetida vira no-op e entrega fora de ordem não anda para trás.
async function guardarMensagem(pool, m) {
  if (!m.conversa || !m.ts) return;
  const meu = m.eco || String(m.remetente).toLowerCase() === EU_IG;
  const resumo = m.tipo === 'texto' ? (m.texto || '').slice(0, 180) : `(${m.tipo})`;
  await pool.query(
    `INSERT INTO jarvis.contato
       (chave, quem, handle, canal, ultima_msg_em, ultima_msg_resumo, ultima_msg_texto, respondido)
     VALUES ($1,$2,$3,'instagram_dm',$4,$5,$6,$7)
     ON CONFLICT (chave) DO UPDATE SET
       quem              = CASE WHEN $7 THEN jarvis.contato.quem ELSE EXCLUDED.quem END,
       handle            = COALESCE(EXCLUDED.handle, jarvis.contato.handle),
       ultima_msg_em     = EXCLUDED.ultima_msg_em,
       ultima_msg_resumo = EXCLUDED.ultima_msg_resumo,
       ultima_msg_texto  = EXCLUDED.ultima_msg_texto,
       respondido        = EXCLUDED.respondido
     WHERE jarvis.contato.ultima_msg_em IS NULL
        OR EXCLUDED.ultima_msg_em > jarvis.contato.ultima_msg_em`,
    [m.conversa, meu ? 'Cells (última foi nossa)' : (m.remetente || 'desconhecido'),
     meu ? null : m.remetente, m.ts, resumo, m.tipo === 'texto' ? m.texto : null, meu]);
}

// ---------------------------------------------------------------- rastreio dos envios
// Pergunta ao Bling se os envios 'enviado' ja chegaram e marca entregue_em.
// Nasceu da varredura de 12/11: 20 dos 29 "a caminho" ja estavam entregues — sem este job
// a tela mente ate alguem lembrar de conferir, e a regua nunca dispara o degrau "chegou".
// O token e o mesmo do despacho (crm.bling_tokens id=1), renovado pelos fluxos de la; se
// estiver vencido o job falha UMA vez no log e tenta de novo no proximo ciclo.
async function rastreioEnvios(pool) {
  const { rows: [t] } = await pool.query('SELECT access_token FROM crm.bling_tokens WHERE id=1');
  if (!t?.access_token) throw new Error('sem token do Bling em crm.bling_tokens');
  const bling = p => req('https://api.bling.com.br/Api/v3' + p,
    { headers: { Authorization: 'Bearer ' + t.access_token, Accept: 'application/json' } });
  const { rows: alvos } = await pool.query(`
    SELECT envio_id, bling_pedido_id FROM creator.envio
     WHERE status = 'enviado' AND bling_pedido_id IS NOT NULL ORDER BY envio_id`);
  let entregues = 0, transito = 0, falhas = 0;
  for (const a of alvos) {
    await sleep(1100);                          // limite do Bling e 3/s
    let desc = '', cod = null;
    try {
      const ped = (await bling('/pedidos/vendas/' + a.bling_pedido_id)).data || {};
      const vol = ((ped.transporte || {}).volumes || [])[0];
      if (!vol) { falhas++; continue; }
      await sleep(1100);
      const obj = (await bling('/logisticas/objetos/' + vol.id)).data || {};
      desc = ((obj.rastreamento || {}).descricao || '').toLowerCase();
      cod = (obj.rastreamento || {}).codigo || obj.codigoRastreamento || null;
    } catch (e) { falhas++; continue; }
    if (desc.includes('entreg') && !desc.includes('não') && !desc.includes('nao')) {
      await pool.query(`UPDATE creator.envio SET status='entregue', entregue_em=now(),
                               rastreio=coalesce(rastreio,$2)
                         WHERE envio_id=$1 AND status='enviado'`, [a.envio_id, cod]);
      entregues++;
    } else transito++;
  }
  return { conferidos: alvos.length, entregues, transito, falhas };
}

// ---------------------------------------------------------------- agendador
// Um replica só, então basta um lock em memória. Se um dia virar 2+, trocar por advisory lock
// do Postgres (pg_try_advisory_lock) — senão os dois batem na Meta ao mesmo tempo.
function agendar(pool, env) {
  const rodando = new Set();
  const roda = async (nome, fn) => {
    if (rodando.has(nome)) return;
    rodando.add(nome);
    const t0 = Date.now();
    try {
      const r = await fn();
      if (typeof env.onMudanca === 'function') env.onMudanca();
      console.log(`[job ${nome}] ok em ${((Date.now()-t0)/1000).toFixed(1)}s`, JSON.stringify(r));
      await logJob(pool, nome, true, JSON.stringify(r), r.novas ?? r.atualizados ?? r.coletados ?? 0);
    } catch (e) {
      console.error(`[job ${nome}] falhou:`, e.message);
      await logJob(pool, nome, false, e.message, 0);
    } finally { rodando.delete(nome); }
  };

  const HORA = 36e5;

  // ⚠️ O CONTAINER RODA EM UTC. 06:00 de Brasília = 09:00 UTC.
  // Antes tudo era setInterval a partir do boot: o job diário caía na hora em que o container
  // subiu pela última vez, então "diário" era um horário aleatório que mudava a cada deploy.
  // Agora é hora de parede — o painel está pronto quando o Gabriel abre de manhã.
  // O offset é fixo de propósito: o Brasil não tem horário de verão desde 2019. Se voltar,
  // isto erra em uma hora e o sintoma é job rodando às 7h.
  const HORA_UTC = 9;

  function diarioAs(hUTC, nome, fn, aCadaDias = 1) {
    const faltaAte = () => {
      const agora = new Date();
      const alvo = new Date(agora);
      alvo.setUTCHours(hUTC, 0, 0, 0);
      // já passou hoje? então é a próxima janela
      if (alvo <= agora) alvo.setUTCDate(alvo.getUTCDate() + aCadaDias);
      return alvo - agora;
    };
    const armar = () => {
      const ms = faltaAte();
      console.log(`[agenda] ${nome} em ${(ms / 36e5).toFixed(1)}h (${hUTC}:00 UTC = ${hUTC - 3}h BRT)`);
      setTimeout(async () => { await roda(nome, fn); armar(); }, ms).unref();
    };
    armar();
  }

  // ⚠️ SEM TOKEN, NÃO AGENDA — e diz isso ALTO, uma vez.
  // Antes os jobs da Meta rodavam mesmo sem `META_TOKEN` e gravavam uma linha de falha por
  // ciclo. Duas consequências ruins: uma execução local (onde o token não existe) suja o
  // `creator.job_log` de PRODUÇÃO e acende "job com falha" no rodapé do painel de verdade;
  // e um deploy que esquecesse o token viraria ruído repetido em vez de um erro só, claro.
  // Falhar uma vez e não agendar é mais honesto que falhar de hora em hora.
  if (env.META_TOKEN) {
    // cadastro novo tem que aparecer na fila rápido — este continua de hora em hora, não faz
    // sentido esperar a janela das 6h para ver quem se cadastrou às 7h.
    setInterval(() => roda('cadastros', () => syncCadastros(pool, env.META_TOKEN, env.aoRegistrar)), HORA).unref();
    setTimeout(() => roda('cadastros', () => syncCadastros(pool, env.META_TOKEN, env.aoRegistrar)), 15000).unref();

    // os diários entram na mesma janela das 6h, espaçados para não competirem entre si
    // pela mesma API nem pelo mesmo pool de conexão.
    diarioAs(HORA_UTC,     'tags',   () => syncTags(pool, env.META_TOKEN));
    diarioAs(HORA_UTC + 1, 'perfis', () => syncPerfis(pool, env.META_TOKEN), 7);

    // primeira rodada 2 min depois do boot, para não competir com o pré-aquecimento do cache.
    // Continua existindo: sem ela, subir o container às 10h deixaria a tela velha até o dia
    // seguinte — a janela fixa resolve a previsibilidade, não o boot.
    setTimeout(() => roda('tags', () => syncTags(pool, env.META_TOKEN)), 120000).unref();
  } else {
    console.error('[agenda] META_TOKEN ausente — tags, perfis e cadastros NÃO foram agendados');
  }

  if (env.APIFY_TOKEN) diarioAs(HORA_UTC, 'apify', () => syncApify(pool, env.APIFY_TOKEN));
  else console.error('[agenda] APIFY_TOKEN ausente — apify NÃO foi agendado');

  // vendas: DE HORA EM HORA e SEM depender de token nenhum — só lê o Postgres da casa.
  // Fica fora do `if (META_TOKEN)` de propósito: é o job que mantém o dinheiro certo, e o
  // dia em que o token da Meta expirar não pode levar a apuração junto.
  // Roda 30s depois do boot para o painel já subir com o mês corrente fechado.
  setInterval(() => roda('vendas', () => syncVendas(pool)), HORA).unref();
  setTimeout(() => roda('vendas', () => syncVendas(pool)), 30000).unref();

  // rastreio: 2x ao dia (6h e 15h BRT) — e o que faz "a caminho" virar "chegou" sozinho e
  // dispara o degrau "chegou" da regua no dia certo. Le o token do Bling do banco.
  diarioAs(HORA_UTC + 1, 'rastreio', () => rastreioEnvios(pool));
  diarioAs(HORA_UTC + 9, 'rastreio', () => rastreioEnvios(pool));

  // aviso "seu envio esta a caminho" (3o degrau da regua — Gabriel, 12/12/26). De hora em
  // hora, por VARREDURA e nao por gancho no endpoint: o despacho grava no banco por tres
  // maos (painel, motor sintese/despacho, conserto manual) e o aviso tem que sair igual nos
  // tres casos. So agendado quando o e-mail direto esta ligado (env.aoDespachar vem nulo
  // sem EMAIL_DIRETO+EMAIL_KEY) — no caminho Klaviyo este aviso nunca existiu como
  // automatico, entao nao ha o que substituir.
  if (env.aoDespachar) {
    setInterval(() => roda('email_despacho', () => emailsDespacho(pool, env.aoDespachar)), HORA).unref();
    setTimeout(() => roda('email_despacho', () => emailsDespacho(pool, env.aoDespachar)), 90000).unref();
  }

  // ficha: mesma regra do vendas — só lê o Postgres da casa, então não depende de token e
  // não pode cair junto com a Meta. É ele que leva CPF, PIX e endereço do formulário de
  // inscrição para a ficha que o portal mostra. Roda 45s depois do boot para não competir
  // com o `vendas`.
  setInterval(() => roda('ficha', () => fichaDoCadastro(pool)), HORA).unref();
  setTimeout(() => roda('ficha', () => fichaDoCadastro(pool)), 45000).unref();

  return { roda, syncTags, syncPerfis, syncApify, syncVendas, fichaDoCadastro };
}

// ---------------------------------------------------------------- aviso de despacho
// Quem foi despachado e ainda nao foi avisado. As travas, na ordem em que importam:
//   - SO com rastreio em maos: aviso sem codigo e promessa, nao aviso (o codigo pode
//     chegar depois pelo job de rastreio do Bling — a varredura pega na rodada seguinte);
//   - FORWARD-ONLY, 72h: ligar a chave um dia NAO pode despejar e-mail no historico
//     (regra dura do Gabriel: backfill nunca dispara — 212 envios antigos ficariam de fora
//     de qualquer jeito, e e o comportamento certo);
//   - idempotente pelo email_log (payload.envio_id) — e o mesmo rastro que a tela ja le;
//   - teto de 40 por rodada: um conserto em massa no banco vira no maximo um gotejo;
//   - envio de TESTE nao avisa ninguem (obs com 'teste' — ex.: 'TESTE do Gabriel').
async function emailsDespacho(pool, avisar) {
  const fila = (await pool.query(`
    SELECT e.envio_id, e.parceiro_id, e.tipo, e.itens, e.rastreio, p.email, p.nome
      FROM creator.envio e
      JOIN creator.parceiro p USING (parceiro_id)
     WHERE e.status = 'enviado' AND e.rastreio IS NOT NULL
       AND e.enviado_em >= now() - interval '72 hours'
       AND coalesce(e.obs,'') NOT ILIKE '%teste%'
       AND p.email IS NOT NULL AND p.comunidade AND p.status = 'ativo'
       AND NOT coalesce(p.arquivado, false)
       AND NOT EXISTS (SELECT 1 FROM creator.email_log el
                        WHERE el.tipo = 'rastreio'
                          AND el.payload->>'envio_id' = e.envio_id::text)
     ORDER BY e.enviado_em
     LIMIT 40`)).rows;

  let enviados = 0, falhas = 0;
  for (const f of fila) {
    try {
      const payload = await avisar(f);   // manda o e-mail; lanca se o provedor recusar
      await pool.query(`
        INSERT INTO creator.email_log (parceiro_id, para, assunto, tipo, canal, estado, payload)
        VALUES ($1,$2,$3,'rastreio','app','enviado',$4)`,
        [f.parceiro_id, f.email, 'Seu envio está a caminho',
         JSON.stringify({ envio_id: f.envio_id, rastreio: f.rastreio, ...payload })]);
      enviados++;
    } catch (e) {
      falhas++;
      // falha NAO grava email_log de proposito: sem a linha, a proxima rodada tenta de
      // novo sozinha. Gravar 'falhou' aqui travaria o dedup e silenciaria o reenvio.
      console.error('[email_despacho] envio ' + f.envio_id + ':', e.message);
    }
  }
  return { fila: fila.length, enviados, falhas };
}

module.exports = { syncTags, syncPerfis, syncApify, syncCadastros, syncVendas, fichaDoCadastro, rastreioEnvios,
                   emailsDespacho,
                   avisarRegistro, perfilDe, salvarPerfil,
                   guardarStory, guardarVideo, buscarVideoDe, limparMidia,
                   extrairStories, agendar, logJob, extrairMensagens, guardarMensagem };
