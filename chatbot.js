/**
 * 🤖 BOT WHATSAPP "LELÊ" — ALMEIDA CESTAS
 * Versão com fallback local + interpretação opcional via OpenAI (gpt-4.1-mini)
 *
 * - Para ativar OpenAI: export OPENAI_API_KEY="sua_key_aqui"
 * - Mantive o fluxo original (pix, comprovante, envio p/ atendente, sheets, timers).
 */

require('dotenv').config({ quiet: true });
const qrcode = require('qrcode-terminal');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');
const QRCode = require('qrcode');

// ======================
// CONFIGURAÇÕES
// ======================
const DATA_DIR = path.join(__dirname, 'catalogo');
const PRODUTOS_DIR = path.join(__dirname, 'produtos');
const IMAGENS_DIR = path.join(__dirname, 'imagens');
const NUMERO_ATENDENTE = '5511988220953@c.us';
const PIX_CODE = '11 99369-7504';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || null;
const OPENAI_MODEL = 'gpt-4.1-mini'; // conforme solicitado

// ======================
// ESTADOS GLOBAIS
// ======================
const mensagensProcessadas = new Set();
const pedidosPendentes = new Map();
const ultimosProdutosEnviados = new Map();
const reminderTimers = new Map();

let botStartTime = 0;

// ======================
// FRETES
// ======================
const FRETES = {
  "osasco": 20,
  "barueri": 17,
  "carapicuíba": 20,
  "carapicuiba": 20,
  "cajamar": 10,
  "santana de parnaíba": 10,
  "santana de parnaiba": 10
};

// ======================
// UTILIDADES
// ======================
function normalizar(txt = '') {
  try {
    return txt.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  } catch {
    return (txt || '').toLowerCase().trim();
  }
}

function nomeOficialCidade(chave) {
  const mapa = {
    "osasco": "Osasco",
    "barueri": "Barueri",
    "carapicuiba": "Carapicuíba",
    "carapicuíba": "Carapicuíba",
    "cajamar": "Cajamar",
    "santana de parnaiba": "Santana de Parnaíba",
    "santana de parnaíba": "Santana de Parnaíba"
  };
  return mapa[chave] || chave;
}

function carregarProdutos(categoria) {
  const file = path.join(PRODUTOS_DIR, `${categoria}.json`);
  if (!fs.existsSync(file)) return [];
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error("Erro ao parsear arquivo de produtos:", file, err.message);
    return [];
  }
}

// enviarMensagem sem delay — você pediu sem delay
async function enviarMensagem(dest, txt) {
  try {
    await client.sendMessage(dest, txt);
  } catch (err) {
    console.error("Erro ao enviar mensagem para", dest, err && err.message);
  }
}

// ======================
// OPENAI - interpretação (opcional)
// ======================
async function interpretarComOpenAI(userMsg, produtos) {
  if (!OPENAI_API_KEY) return null;
  if (!Array.isArray(produtos) || produtos.length === 0) return null;

  // Preparar prompt: listagem dos itens com índices
  const itemsText = produtos.map((p, i) => `${i+1}. ${p.nome} — R$ ${Number(p.preco).toFixed(2)}`).join('\n');

  const system = `Você recebe uma mensagem curta de um cliente e uma lista numerada de produtos (nome + preço).
Retorne SOMENTE um JSON com a chave "index" (1-based) indicando o item selecionado,
ou "index": -1 se nenhuma correspondência for encontrada.
Se houver ambiguidade, escolha o item mais provável. Não escreva texto fora do JSON.`;

  const user = `Produtos:
${itemsText}

Mensagem do cliente: """${userMsg}"""`;

  try {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${OPENAI_API_KEY}`
      },
      body: JSON.stringify({
        model: OPENAI_MODEL,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        temperature: 0.0,
        max_tokens: 60
      })
    });

    if (!resp.ok) {
      console.error('OpenAI responded with', resp.status, await resp.text());
      return null;
    }

    const data = await resp.json();
    const content = (data?.choices?.[0]?.message?.content || '').trim();

    // extrair JSON de dentro do texto
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : JSON.parse(content);
    if (parsed && typeof parsed.index === 'number') {
      if (parsed.index === -1) return null;
      const idx = parsed.index - 1;
      if (produtos[idx]) return Object.assign({}, produtos[idx]); // copia segura
      return null;
    }
    return null;
  } catch (err) {
    console.error('Erro ao consultar OpenAI:', err && err.message);
    return null;
  }
}

// ======================
// INTERPRETAÇÃO LOCAL (rápida/fallback)
// ======================
function interpretarEscolhaLocal(texto, produtos) {
  const txt = normalizar(texto);
  if (!produtos?.length) return null;

  // reconhecer "opção 2", "op 2", "opcao 2", "2", "2."
  const numeroMatch = txt.match(/(?:op[cç][aã]o|op|n[úu]mero)?\s*\.?\s*(\d+)\b/);
  if (numeroMatch) {
    const idx = parseInt(numeroMatch[1], 10) - 1;
    if (produtos[idx]) return Object.assign({}, produtos[idx]);
  }

  // recognize patterns like "2" alone but make sure last products were sent (we only call this when list exists)
  const singleNum = txt.match(/^(\d+)[\.\s]*$/);
  if (singleNum) {
    const idx = parseInt(singleNum[1], 10) - 1;
    if (produtos[idx]) return Object.assign({}, produtos[idx]);
  }

  // textual matches against name or price
  for (const p of produtos) {
    const nome = normalizar(p.nome || '');
    if (nome && txt.includes(nome)) return Object.assign({}, p);
    // price patterns "149.90" or "149,90" or "149"
    const priceComma = (Number(p.preco).toFixed(2)).replace('.', ',');
    if (txt.includes(priceComma) || txt.includes(String(Math.round(p.preco)))) return Object.assign({}, p);
  }

  if (txt.includes('essa') || txt.includes('esse') || txt.includes('isso') || txt.includes('essa aqui') || txt.includes('essa ai') || txt.includes('essa aí')) {
    return Object.assign({}, produtos[0]);
  }

  return null;
}

// wrapper: tenta local, se null e OPENAI ativada, tenta OpenAI
async function interpretarEscolha(texto, produtos) {
  const local = interpretarEscolhaLocal(texto, produtos);
  if (local) return local;
  // se houver lista e chave OPENAI, tente
  if (OPENAI_API_KEY && produtos && produtos.length > 0) {
    try {
      const ai = await interpretarComOpenAI(texto, produtos);
      if (ai) return ai;
    } catch (err) {
      console.error('Erro interpretacao AI:', err && err.message);
    }
  }
  return null;
}

// ======================
// PIX helpers (TLV / CRC16)
// ======================
function tlv(tag, value) {
  const len = String(Buffer.byteLength(value, "utf8")).padStart(2, "0");
  return `${tag}${len}${value}`;
}
function crc16(payload) {
  const buf = Buffer.from(payload, "utf8");
  let crc = 0xffff;
  for (let b of buf) {
    crc ^= (b << 8);
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

// ======================
// WHATSAPP CLIENT
// ======================
const client = new Client({
  authStrategy: new LocalAuth({ dataPath: path.join(DATA_DIR, 'session') }),
  puppeteer: { headless: true, args: ['--no-sandbox'] }
});
client.setMaxListeners(50);

// ======================
// MENUS e LISTAGEM
// ======================
async function enviarMenu(destino) {
  const text = `🛍️ *MENU PRINCIPAL - ALMEIDA CESTAS* 🛍️

1️⃣ 🌹 *Flores para Presentear*
2️⃣ 🥐 *Cestas de Café da Manhã*
3️⃣ 🎁 *Cestas de Presente*
4️⃣ 🍽️ *Peça pelo iFood*

💝 *Cupom exclusivo:* AMOR15 (15% OFF)

Digite o número da opção, nome do produto ou "voltar": 🔢`;
  await enviarMensagem(destino, text);
}
async function listarCategoria(destino, categoria) {
  const lista = carregarProdutos(categoria);
  if (!lista.length) return enviarMensagem(destino, "⚠️ Nenhum item disponível no momento.");
  ultimosProdutosEnviados.set(destino, lista);
  await enviarMensagem(destino, `✨ Aqui estão nossas *${categoria.toUpperCase()}* disponíveis:`);
  for (let i = 0; i < lista.length; i++) {
    const item = lista[i];
    const imagemPath = path.join(IMAGENS_DIR, item.imagem || '');
    const legenda = `💝 *Opção ${i + 1}: ${item.nome}*\n${item.descricao}\n💰 R$ ${Number(item.preco).toFixed(2)}\n\nPara comprar, digite "opção ${i + 1}", o nome ou o valor.`;
    try {
      if (imagemPath && fs.existsSync(imagemPath)) {
        const media = MessageMedia.fromFilePath(imagemPath);
        await client.sendMessage(destino, media, { caption: legenda });
      } else {
        await client.sendMessage(destino, legenda);
      }
    } catch (err) {
      console.error("Erro ao enviar produto/imagem:", err && err.message);
      await client.sendMessage(destino, legenda);
    }
  }
  await enviarMensagem(destino, "Qual você prefere? 💐");
}

// ======================
// FLUXO PRINCIPAL: MESSAGE
// ======================
client.on('message', async (msg) => {
  try {
    // ignorar mensagens sem corpo e sem mídia
    if (!msg.body && !msg.hasMedia) return;
    if (msg.type !== 'chat' && msg.type !== 'image') return;
    if (msg.from.endsWith('@g.us')) return;
    if (msg.id.fromMe) return;

    // bloquear mensagens antigas (antes do botStartTime)
    if (botStartTime && (msg.timestamp * 1000) < botStartTime) return;

    const texto = (msg.body || '').trim();
    const textoNormal = normalizar(texto);
    const contato = await msg.getContact();
    let pedido = pedidosPendentes.get(msg.from);

    // limpar timers se pedido saiu de aguardando_pagamento
    if (reminderTimers.has(msg.from) && pedidosPendentes.get(msg.from)?.status !== 'aguardando_pagamento') {
      try { clearTimeout(reminderTimers.get(msg.from)); } catch {}
      reminderTimers.delete(msg.from);
    }

    // --------- 1) imagem como comprovante -----------
    if (msg.hasMedia && pedido?.status === "aguardando_pagamento") {
      try {
        const media = await msg.downloadMedia();
        pedido.status = "finalizado";
        const total = (pedido.item.preco + (pedido.frete || 0) + (pedido.comCartao ? 13 : 0)).toFixed(2);
        const dataAtual = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });

        // montar resumo com link pro cliente
        const clienteLink = `https://wa.me/${msg.from.replace('@c.us','')}`;
        const resumo = `
────────────
📦 *NOVO PEDIDO CONFIRMADO!*
────────────
👤 Cliente: ${contato.pushname || msg.from}
🎁 Item: ${pedido.item.nome}
💌 Cartão: ${pedido.comCartao ? "Sim" : "Não"}
🖊️ Mensagem: ${pedido.fraseCartao || "—"}
🚚 Cidade: ${pedido.cidade}
📍 Endereço: ${pedido.endereco}
📝 Obs: ${pedido.observacao || "—"}
💰 Total: R$ ${total}
📅 Data: ${dataAtual}
🔗 Cliente: ${clienteLink}
────────────`;

        await client.sendMessage(NUMERO_ATENDENTE, resumo);
        await client.sendMessage(NUMERO_ATENDENTE, media, { caption: "🧾 Comprovante" });

        // enviar para planilha (opcional)
        try {
          const response = await fetch("https://script.google.com/macros/s/AKfycbxJ68XDMAashhYnLMZrJCcf5k7O1Ry7vnht4uXlFhG6RshcHMozU1xuwrxaYNvPv8QB/exec", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              nome: contato.pushname || msg.from,
              produto: pedido.item.nome,
              valor: parseFloat(total),
              cidade: pedido.cidade,
              status: "Pago",
              data: dataAtual
            })
          });
          const result = await response.text();
          console.log("✅ Pedido enviado para planilha:", result);
        } catch (err) {
          console.error("❌ Erro ao enviar pedido para Google Sheets:", err.message);
        }

        if (reminderTimers.has(msg.from)) {
          clearTimeout(reminderTimers.get(msg.from));
          reminderTimers.delete(msg.from);
        }

        await enviarMensagem(msg.from, "✅ Pagamento confirmado! Seu pedido será embalado e enviado em até 90 minutos. 🎁");

        // mensagem de atualização após 3 minutos
        setTimeout(async () => {
          try {
            await enviarMensagem(
              msg.from,
              "🍫✨ *Seu pedido já está sendo separado com muito carinho por uma de nossas colaboradoras!* 💝\n\n" +
              "🕒 O tempo médio de preparo e envio é de *45 a 90 minutos*, então logo ele estará a caminho! 🚚\n\n" +
              'Se precisar de ajuda ou quiser acompanhar seu pedido, digite *"atendente"* e nossa equipe te ajuda rapidinho 💬'
            );
          } catch (err) {
            console.error("Erro ao enviar atualização pós-pagamento:", err && err.message);
          }
        }, 3 * 60 * 1000);

        pedidosPendentes.delete(msg.from);
        return;
      } catch (err) {
        console.error("Erro processando comprovante:", err && err.message);
        await enviarMensagem(msg.from, "⚠️ Ocorreu um erro ao processar o comprovante. Pode tentar reenviar, por favor?");
        return;
      }
    }

    // --------- 2) comando global - falar com atendente -----------
    if (["falar com atendente", "fale com atendente", "atendente"].some(t => textoNormal.includes(t))) {
      await enviarMensagem(msg.from, "👩‍💼 Conectando você com uma atendente...");
      await client.sendMessage(NUMERO_ATENDENTE, `👩‍💼 *Novo atendimento solicitado!*\nCliente: ${contato.pushname || msg.from}\nContato: https://wa.me/${msg.from.replace('@c.us','')}`);
      pedidosPendentes.delete(msg.from);
      ultimosProdutosEnviados.delete(msg.from);
      return;
    }

    // --------- 3) saudação inicial -----------
    const neutras = ["oi", "ola", "olá", "boa tarde", "bom dia", "boa noite", "oii", "oie"];
    if (neutras.includes(normalizar(texto)) && !pedido) {
      await enviarMensagem(msg.from, `👋 Olá ${contato.pushname || ''}! Sou a *Lelê* da *Almeida Cestas*! 💝`);
      await enviarMensagem(msg.from, "✨ Temos flores, cestas e presentes lindos pra todas as ocasiões!");
      await enviarMenu(msg.from);
      return;
    }

    // --------- 4) recomeçar/menu -----------
    if (["menu", "nova opcao", "nova opção", "inicio", "recomecar", "recomeçar", "voltar"].some(t => textoNormal.includes(t))) {
      pedidosPendentes.delete(msg.from);
      ultimosProdutosEnviados.delete(msg.from);
      if (reminderTimers.has(msg.from)) { clearTimeout(reminderTimers.get(msg.from)); reminderTimers.delete(msg.from); }
      await enviarMensagem(msg.from, "🔄 Tudo bem! Vamos recomeçar o atendimento a partir do menu principal.");
      await enviarMenu(msg.from);
      return;
    }

    // --------- 5) menu shortcuts (apenas se NÃO estivermos no fluxo de escolha) -----------
    // IMPORTANT: aqui verificamos se o usuário não está no meio de um pedido (pedido === undefined)
    if (!pedido && ["1", "2", "3", "4"].includes(normalizar(texto))) {
      if (textoNormal === "1") return listarCategoria(msg.from, "flores");
      if (textoNormal === "2") return listarCategoria(msg.from, "cafe");
      if (textoNormal === "3") return listarCategoria(msg.from, "presente");
      if (textoNormal === "4") return enviarMensagem(msg.from, "🍽️ Peça também pelo iFood:\n🔗 https://www.ifood.com.br/delivery/cajamar-sp/almeida-cestas-e-presentes----shopping-anhanguera-ipes-polvilho/826f3609-4615-412b-bd8a-3a532864e0c6");
    }

    // --------- 6) detectar seleção de produto (usa ultimosProdutosEnviados) -----------
    const ultimos = ultimosProdutosEnviados.get(msg.from);
    let produto = null;
    if (ultimos && ultimos.length > 0) {
      produto = await interpretarEscolha(texto, ultimos); // tenta local então OpenAI
    }

    if (produto && !pedido) {
      pedido = { item: produto, status: "aguardando_cartao" };
      pedidosPendentes.set(msg.from, pedido);
      await enviarMensagem(msg.from, `✅ *${produto.nome}* selecionado (R$ ${Number(produto.preco).toFixed(2)}).`);
      await enviarMensagem(msg.from, "💌 Deseja adicionar um *cartão personalizado* por mais *R$13,00*? (sim/não)");
      return;
    }

    // --------- 7) CARTÃO -----------
    if (pedido?.status === "aguardando_cartao") {
      const tn = textoNormal;
      if (tn.includes("sim") || tn.includes("quero") || tn.includes("s")) {
        pedido.comCartao = true;
        pedido.status = "aguardando_frase";
        return enviarMensagem(msg.from, "💌 Envie a frase para o cartão:");
      } else if (tn.includes("não") || tn.includes("nao") || tn === 'n') {
        pedido.comCartao = false;
        pedido.status = "aguardando_regiao";
        return enviarMensagem(msg.from, "🚚 Informe sua *região de entrega* (ex: Osasco, Barueri, Cajamar...)");
      } else {
        return enviarMensagem(msg.from, "❓ Pode responder apenas com “sim” ou “não”, por favor?");
      }
    }

    // --------- 8) FRASE DO CARTÃO -----------
    if (pedido?.status === "aguardando_frase") {
      pedido.fraseCartao = texto;
      pedido.status = "aguardando_regiao";
      return enviarMensagem(msg.from, "✨ Mensagem anotada! Agora, informe sua *região de entrega* (ex: Osasco, Barueri, Cajamar...)");
    }

    // --------- 9) REGIÃO -----------
    if (pedido?.status === "aguardando_regiao") {
      const cidadeKey = normalizar(texto);
      if (FRETES[cidadeKey]) {
        pedido.cidade = nomeOficialCidade(cidadeKey);
        pedido.frete = FRETES[cidadeKey];
        pedido.status = "aguardando_endereco";
        await enviarMensagem(msg.from, `📍 Região selecionada: *${pedido.cidade}* (Frete: R$${pedido.frete})`);
        return enviarMensagem(msg.from, "Agora envie o *endereço completo* (Rua, nº, bairro, cidade).");
      } else {
        return enviarMensagem(msg.from, "⚠️ Não encontrei essa região. Tente: Osasco, Barueri, Cajamar, Carapicuíba ou Santana de Parnaíba.");
      }
    }

    // --------- 10) ENDEREÇO -----------
    if (pedido?.status === "aguardando_endereco") {
      pedido.endereco = texto;
      pedido.status = "aguardando_observacao";
      return enviarMensagem(msg.from, "📝 Deseja deixar alguma observação? (ex: entregar antes das 9h, incluir bilhete, etc.) Se não, digite 'não'.");
    }

    // --------- 11) OBSERVAÇÃO -----------
    if (pedido?.status === "aguardando_observacao") {
      pedido.observacao = (textoNormal.includes("não") || textoNormal.includes("nao") || textoNormal.includes("sem")) ? "Nenhuma" : texto;
      pedido.status = "resumo";
      const extra = pedido.comCartao ? 13 : 0;
      const total = (Number(pedido.item.preco) + (pedido.frete || 0) + extra).toFixed(2);

      const resumoMsg = `🧾 *Confira seu pedido:*
🎁 ${pedido.item.nome} — R$ ${Number(pedido.item.preco).toFixed(2)}
${pedido.comCartao ? "💌 Cartão personalizado — R$13,00" : ""}
🚚 Frete (${pedido.cidade}) — R$ ${Number(pedido.frete || 0).toFixed(2)}
💰 *Total: R$ ${total}*

Está tudo certo para prosseguir com o pagamento? (sim/não)`;

      return enviarMensagem(msg.from, resumoMsg);
    }

    // --------- 12) RESUMO -> GERAR PIX -----------
    if (pedido?.status === "resumo") {
      const tn = textoNormal;
      if (tn.includes("sim")) {
        pedido.status = "aguardando_pagamento";

        const extra = pedido.comCartao ? 13 : 0;
        const total = (Number(pedido.item.preco) + (pedido.frete || 0) + extra);
        const totalFixed = Number(total).toFixed(2);

        const chavePix = "+5511993697504";
        const nomeRecebedor = "Almeida Cestas";
        const cidadePix = pedido.cidade || "Cajamar";
        const txid = "PED" + Date.now().toString().slice(-8);

        try {
          let payload = "";
          payload += tlv("00", "01");
          const mai = tlv("00", "BR.GOV.BCB.PIX") + tlv("01", chavePix);
          payload += tlv("26", mai);
          payload += tlv("52", "0000");
          payload += tlv("53", "986");
          payload += tlv("54", totalFixed);
          payload += tlv("58", "BR");
          payload += tlv("59", nomeRecebedor);
          payload += tlv("60", cidadePix);
          const add = tlv("05", txid);
          payload += tlv("62", add);

          const payloadCRC = payload + "6304";
          const crc = crc16(payloadCRC);
          const fullPayload = payload + "63" + "04" + crc;

          // gera QR
          const qrDataURL = await QRCode.toDataURL(fullPayload);
          const qrBase64 = qrDataURL.split(",")[1];
          const media = new MessageMedia("image/png", qrBase64);

          // MSG 1: info + QR
          await client.sendMessage(msg.from, media, {
            caption:
              `💳 *Pagamento via Pix*\n\n💰 *Valor:* R$ ${totalFixed}\n🏪 *Destinatário:* ${nomeRecebedor}\n📍 *Cidade:* ${cidadePix}\n\n📎 *Pix - Copia e Cola*`
          });

          // MSG 2: copia e cola (payload isolado)
          await enviarMensagem(msg.from, fullPayload);

          // mensagem pedindo comprovante
          await enviarMensagem(msg.from, "📸 Assim que efetuar o pagamento, envie o *comprovante aqui neste chat* para confirmarmos seu pedido. 💝");

          // criar timer de lembrete (3 minutos)
          const timer = setTimeout(async () => {
            const pedidoAtual = pedidosPendentes.get(msg.from);
            if (pedidoAtual?.status === "aguardando_pagamento") {
              await enviarMensagem(
                msg.from,
                "⏳ *Falta poucos passos para você adquirir um dos produtos mais queridos da Almeida Cestas!*\n\n" +
                "💌 *Pague o Pix Copia e Cola* para que possamos começar a preparar seu pedido para envio. 🚚💝\n\n" +
                'Deseja mudar o seu pedido? Digite *menu* para voltarmos ao início. 🔁'
              );
            }
          }, 3 * 60 * 1000);

          reminderTimers.set(msg.from, timer);

        } catch (err) {
          console.error("Erro ao gerar PIX/QR:", err && err.message);
          await enviarMensagem(msg.from, `💳 *Formas de Pagamento:*\n💸 Pix: ${PIX_CODE}\n💳 Cartão na entrega (basta avisar aqui)\n\nApós o pagamento, envie o comprovante.`);
        }

        return;
      } else if (tn.includes("não") || tn.includes("nao")) {
        // cancelar
        if (reminderTimers.has(msg.from)) { clearTimeout(reminderTimers.get(msg.from)); reminderTimers.delete(msg.from); }
        pedidosPendentes.delete(msg.from);
        return enviarMensagem(msg.from, "Tudo bem! Quer *voltar ao menu*, escolher uma nova opção ou *falar com atendente*?");
      }
    }

    // --------- 13) AGUARDANDO_PAGAMENTO - respostas do cliente -----------
    if (pedido?.status === "aguardando_pagamento") {
      const tn = textoNormal;

      const negativaPagamento = [
        "não consigo", "nao consigo", "não tenho", "nao tenho",
        "vou pagar", "pago na entrega", "cartão na entrega",
        "depois mando", "mais tarde", "não fiz", "nao fiz",
        "não paguei", "nao paguei", "sem comprovante", "nao consigo enviar"
      ];

      if (negativaPagamento.some(f => tn.includes(normalizar(f)))) {
        await enviarMensagem(msg.from, "Tudo bem 💛! Deseja que eu te conecte com uma atendente pra finalizar o pedido? (sim/não)");
        pedido.status = "aguardando_atendente";
        return;
      }

      if (pedido.status === "aguardando_atendente" && (tn.includes("sim") || tn.includes("quero") || tn.includes("pode"))) {
        await enviarMensagem(msg.from, "👩‍💼 Conectando você com uma atendente...");
        await client.sendMessage(NUMERO_ATENDENTE, `👩‍💼 *Cliente precisa de ajuda para finalizar o pagamento!*\n\n👤 ${contato.pushname || msg.from}\n💬 Contato: https://wa.me/${msg.from.replace('@c.us','')}`);
        pedidosPendentes.delete(msg.from);
        if (reminderTimers.has(msg.from)) { clearTimeout(reminderTimers.get(msg.from)); reminderTimers.delete(msg.from); }
        return;
      }

      if (pedido.status === "aguardando_atendente" && (tn.includes("não") || tn.includes("nao"))) {
        await enviarMensagem(msg.from, "Sem problema 😊! Estarei por aqui caso precise mais tarde. 💐");
        pedidosPendentes.delete(msg.from);
        if (reminderTimers.has(msg.from)) { clearTimeout(reminderTimers.get(msg.from)); reminderTimers.delete(msg.from); }
        return;
      }

      // caso padrão: lembrar do comprovante e oferecer atendente
      await enviarMensagem(msg.from, "💭 Assim que enviar o comprovante, seu pedido será confirmado. Caso tenha algum problema, posso te conectar com uma atendente. Deseja isso? (sim/não)");
      pedido.status = "aguardando_atendente";
      return;
    }

    // --------- 14) fallback (não entendeu) -----------
    if (!pedido) {
      return enviarMensagem(msg.from, "❓ Não entendi sua opção. Pode repetir o nome, número ou marcar o produto que deseja?");
    }

  } catch (err) {
    console.error("Erro no handler de mensagem:", err && err.message);
  }
});

// ======================
// EVENTOS: qr & ready
// ======================
client.on('qr', qr => { console.clear(); qrcode.generate(qr, { small: true }); });

client.on('ready', () => {
  botStartTime = Date.now();
  console.log('💚 LELÊ PRONTA — versão com integração OpenAI e Google Sheets.');
  pingStatus();
  setInterval(pingStatus, 10 * 60 * 1000);
});

client.initialize();

// ======================
// pingStatus (mantive) - envia para seu script do painel
// ======================
async function pingStatus() {
  try {
    await fetch("https://script.google.com/macros/s/AKfycbxJ68XDMAashhYnLMZrJCcf5k7O1Ry7vnht4uXlFhG6RshcHMozU1xuwrxaYNvPv8QB/exec", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tipo: "ping" })
    });
    console.log("🟢 Status enviado para o painel (bot ligado).");
  } catch (err) {
    console.error("❌ Falha ao enviar status:", err && err.message);
  }
}
