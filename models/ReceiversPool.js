const { Schema, model } = require("mongoose");

const ReceiversPoolSchema = new Schema({
  eventSelected: {
    type: String,
    required: true,
  },
  device: {
    type: Object,
    required: true,
    unique: false,
  },
  type: {
    type: String,
    required: true,
    unique: false,
  },
  status: {
    type: String,
    required: true,
    default: "Operational",
    unique: false,
  },
  activity: {
    type: Boolean,
    require: true,
    default: false,
    unique: false,
  },
  comment: {
    type: String,
    required: false,
    default: "No comment",
    unique: false,
  },
  provider: {
    type: String,
    required: true,
    unique: false,
  },
  company: {
    type: String,
    required: true,
  },
  contract_type:{
    type: String,
    required: true,
    unique: false,
    default: "event",
  }
});

ReceiversPoolSchema.method("toJSON", function () {
  const { _id, __v, ...object } = this.toObject();

  object.id = _id;
  return object;
});

// Indices. La coleccion crecio a ~78k documentos sin ningun indice secundario,
// asi que cada consulta era un COLLSCAN completo.
//
// Todos los filtros reales llevan eventSelected + company (controller/event.js 368/571/719,
// controller/receiver.js 213, controller/receiverWorker.js 126) y ordenan por device,
// de modo que un solo indice compuesto los sirve a todos:
//   - { company, eventSelected } con proyeccion { device: 1 } -> consulta cubierta (sin leer documentos)
//   - { eventSelected, company, device: { $in } } con proyeccion { device: 1 } -> consulta cubierta
//   - { type, eventSelected, company }.sort({ device: 1 }) -> rango por prefijo, ya ordenado por device
ReceiversPoolSchema.index({ eventSelected: 1, company: 1, device: 1 });

// Buscador global del pool (controller/search.js:265, searchingDevicePool).
// Filtra por company en igualdad y ordena por _id, pero sus tres ramas son $regex
// sin anclar, que no pueden hacer seek: hasta ahora el plan recorria el indice _id_
// ENTERO (78.627 claves, 245 ms medidos) para un termino sin resultados.
// Este indice sirve la igualdad y el orden a la vez, asi que el recorrido queda
// acotado a los documentos de esa compania: 15 de las 17 bajan a <5.000 docs,
// y la mayor de 78.627 a 35.709.
ReceiversPoolSchema.index({ company: 1, _id: 1 });

module.exports = model("ReceiversPool", ReceiversPoolSchema);
