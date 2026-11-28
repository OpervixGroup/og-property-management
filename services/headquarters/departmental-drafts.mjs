export function departmentalDrafts(title,stage,lang) {
  const spanish = lang === 'es';
  const tasks = [
    ['Riesgo','Risk','Confirmar riesgos de acceso y dependencias con el cliente.','Confirm access risks and dependencies with the client.'],
    ['Legal','Legal','Revisar confidencialidad, alcance contractual y responsables de aprobación.','Review confidentiality, contract scope and approval owners.'],
    ['COO','COO','Validar capacidad, responsables y calendario de entrega.','Validate capacity, owners and delivery dates.'],
    ['CEO','CEO','Revisar el valor para el cliente y decidir si continuar.','Review client value and decide whether to proceed.'],
    ['Equipo de TI','IT Team','Confirmar sistemas, integraciones y requisitos técnicos pendientes.','Confirm systems, integrations and outstanding technical requirements.']
  ];
  const milestones = spanish ? ['Preparar la reunión inicial','Validar antes de presentar la propuesta','Resolver antes del acuerdo','Confirmar durante el traspaso','Documentar para el cierre'] : ['Prepare for discovery','Validate before presenting the proposal','Resolve before agreement','Confirm during handover','Document for closure'];
  return tasks.map(([role,en,esText,enText])=>({role,label:spanish?role:en,text:title+' — '+milestones[stage]+'. '+(spanish?esText:enText)}));
}
