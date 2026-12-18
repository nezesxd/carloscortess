import {
  collection, doc, getDoc, getDocs, query, where,
  runTransaction, writeBatch
} from "https://www.gstatic.com/firebasejs/10.7.1/firebase-firestore.js";

const CONFIG_REF = (db) => doc(db, "configuracoes", "modo_feriado");
const TIME_ZONE = "America/Bahia";

export function dataHojeBrasil() {
  const partes = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const p = Object.fromEntries(partes.map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function adicionarDia(data) {
  const d = new Date(`${data}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export async function obterModoFeriado(db) {
  const snap = await getDoc(CONFIG_REF(db));
  return snap.exists() ? snap.data() : { ativo: false };
}

export async function definirModoFeriado(db, ativo) {
  const ref = CONFIG_REF(db);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    const atual = snap.exists() ? snap.data() : {};
    tx.set(ref, {
      ...atual,
      ativo: Boolean(ativo),
      // Ao ativar, começa a contar a partir de hoje; não move filas antigas.
      ...(ativo && !atual.ativo ? { ultimaDataProcessada: dataHojeBrasil() } : {}),
      atualizadoEm: new Date().toISOString()
    }, { merge: true });
  });
}

/**
 * Migração oportunista: roda quando qualquer pessoa abre/usa o site.
 * Não depende de Cloud Functions, Blaze ou Cloud Scheduler.
 * Cada cliente é atualizado no próprio documento e só se ainda estiver
 * na data de origem e com status pendente, evitando transferência duplicada.
 */
export async function processarViradaModoFeriado(db) {
  const ref = CONFIG_REF(db);
  const hoje = dataHojeBrasil();
  const lockId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  let adquiriu = false;

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists() || !snap.data().ativo) return;
      const dados = snap.data();
      const lockAte = Number(dados.lockAte || 0);
      if (lockAte > Date.now() && dados.lockId !== lockId) return;
      tx.set(ref, { lockId, lockAte: Date.now() + 120000 }, { merge: true });
      adquiriu = true;
    });

    if (!adquiriu) return;

    let configSnap = await getDoc(ref);
    let ultima = configSnap.exists() ? configSnap.data().ultimaDataProcessada : null;
    if (!ultima) {
      await runTransaction(db, async (tx) => {
        const atual = await tx.get(ref);
        if (atual.exists() && atual.data().lockId === lockId) {
          tx.set(ref, { ultimaDataProcessada: hoje }, { merge: true });
        }
      });
      return;
    }

    // Processa dia a dia caso o site tenha ficado fechado por mais de uma noite.
    while (ultima < hoje) {
      const proxima = adicionarDia(ultima);
      const q = query(collection(db, "fila"), where("data", "==", ultima));
      const snapshot = await getDocs(q);
      let batch = writeBatch(db);
      let quantidade = 0;

      for (const item of snapshot.docs) {
        const cliente = item.data();
        if (cliente.status !== "aguardando" && cliente.status !== "cortando") continue;
        // Atualiza somente registros ainda na data de origem.
        batch.update(item.ref, {
          data: proxima,
          dataOriginal: cliente.dataOriginal || cliente.data,
          transferidoModoFeriado: true,
          ultimaTransferenciaModoFeriado: new Date().toISOString()
        });
        quantidade++;
        if (quantidade === 450) {
          await batch.commit();
          batch = writeBatch(db);
          quantidade = 0;
        }
      }
      if (quantidade) await batch.commit();

      // Marca o dia concluído somente depois de gravar todos os clientes.
      await runTransaction(db, async (tx) => {
        const atual = await tx.get(ref);
        if (!atual.exists() || atual.data().lockId !== lockId) throw new Error("A execução perdeu a trava de processamento.");
        tx.set(ref, { ultimaDataProcessada: proxima, lockAte: Date.now() + 120000 }, { merge: true });
      });
      ultima = proxima;
    }
  } catch (error) {
    console.error("Erro ao processar Modo Feriado:", error);
  } finally {
    if (adquiriu) {
      try {
        await runTransaction(db, async (tx) => {
          const snap = await tx.get(ref);
          if (snap.exists() && snap.data().lockId === lockId) {
            tx.set(ref, { lockId: null, lockAte: 0 }, { merge: true });
          }
        });
      } catch (error) {
        console.warn("Não foi possível liberar a trava do Modo Feriado:", error);
      }
    }
  }
}

export function iniciarVerificacaoModoFeriado(db) {
  const executar = () => processarViradaModoFeriado(db);
  executar();
  const intervalo = setInterval(executar, 30000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) executar();
  });
  window.addEventListener("focus", executar);
  return () => clearInterval(intervalo);
}
