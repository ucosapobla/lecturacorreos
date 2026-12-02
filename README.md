# Pedidos de Outlook: PDF por cliente, JSON e informes

Modulo independiente en **JavaScript (ES modules)** para el buzon
**tic@ucosapobla.es**. Lee el servidor IMAP que usa Outlook; no necesita abrir
Outlook ni envia correo. No modifica mensajes, carpetas ni marcas de lectura.
Usa ImapFlow, MailParser, el SDK oficial de OpenAI, Zod, pdf-lib y Decimal.js.

La primera version funciona por comandos. No se ha configurado ninguna tarea
programada ni se ha conectado al buzon real: faltan la contrasena/token IMAP y
la clave API de OpenAI, que se guardan solo en el archivo privado.

Repositorio independiente: https://github.com/ucosapobla/lecturacorreos

Incluye exclusivamente el trabajo de lectura y analisis de correos del 30 de noviembre de 2026. No contiene los conectores anteriores de redes sociales ni sus credenciales.

## 1. Instalacion y secretos

Requiere Node.js 22.13 o superior. Desde la carpeta de lecturacorreos:

~~~powershell
npm ci
Copy-Item .env.example .env
notepad .env
~~~

**Si .env ya existe, no lo sobrescribas**; en una instalacion nueva copia primero .env.example.
Completa solo:

~~~dotenv
MAIL_USER=tic@ucosapobla.es
MAIL_PASSWORD="CONTRASENA_DEL_BUZON"
OPENAI_API_KEY="CLAVE_API_OPENAI"
~~~

El servidor confirmado es **imap.serviciodecorreo.es:993, SSL/TLS** con
certificado validado. SMTP smtp.serviciodecorreo.es:465 no se utiliza: no hay envio.
MAIL_ACCESS_TOKEN permite utilizar un token OAuth IMAP en proveedores que lo
exijan; no acepta un token de Microsoft Graph ni renueva OAuth automaticamente.

No pegues claves en el chat ni en argumentos de terminal. El modulo carga
.env, Las variables del proceso
tienen prioridad. Los ejemplos publicos no contienen secretos.

## 2. Probar primero, sin correo ni OpenAI

~~~powershell
npm run orders -- demo
~~~

Genera seis PDF ficticios, JSON de pedidos/facturas y un HTML interactivo en
data-demo/reports/order/informe.html. Muestra tres sectores,
cambios de productos y cantidades. Todo aparece como DEMOSTRACION y esta
carpeta esta excluida de Git. Nunca mezcla la demo con los datos reales.

## 3. Carpeta de datos y catalogos

~~~powershell
npm run orders -- init
~~~

Por defecto guarda en **Documentos/Pedidos-UCO**, fuera del repositorio. Puedes
cambiar ORDERS_DATA_DIR con una ruta absoluta. Guarda esta carpeta en una
ubicacion privada con copia de seguridad. Cada cliente tiene una carpeta estable:

~~~text
Pedidos-UCO/
  config/customers.json
  config/products.json
  _pendientes/<remitente>/pdfs/<sha256>.pdf
  clientes/<nombre>--<id-estable>/
    pdfs/<sha256>.pdf
    json/<sha256>.json
  extractions/<sha256>.json
  reports/order/report.json
  reports/order/informe.html
  reports/invoice/report.json
  state.json
~~~

El nombre del adjunto no se usa como ruta. El PDF original se conserva. Un
cliente puede identificarse de forma provisional por el remitente; tras la
extraccion manda la identidad del cliente que aparece en el PDF, por ejemplo
cuando el comercial reenvia pedidos de varios clientes. El JSON organizado indica
el estado actual y la procedencia de cada PDF. Si se reasigna un cliente, se
conservan copias anteriores como trazabilidad; los informes usan solo state.json.

Edita config/customers.json. Los sectores son datos confirmados del negocio,
no una suposicion de la IA. Ejemplo ficticio:

~~~json
{
  "customers": [
    {
      "id": "cliente-001",
      "name": "Restaurante de ejemplo",
      "tax_ids": ["CIF_REAL_DEL_CLIENTE"],
      "emails": ["pedidos@cliente.example"],
      "aliases": ["Nombre comercial del cliente"],
      "sector": "restauracion"
    }
  ]
}
~~~

Usa, por ejemplo, hosteleria, restauracion, supermercados u otros. Sin
clasificacion, queda sin_clasificar. Prioridad: NIF/CIF, despues nombre/alias
exacto y no ambiguo. No se unen clientes solo porque compartan remitente.

Edita config/products.json para equivalencias exactas de productos y envases:

~~~json
{
  "products": [
    {
      "id": "tomate-001",
      "name": "Tomate",
      "codes": ["CODIGO_REAL"],
      "aliases": ["Tomate suelto"],
      "base_unit": "kg",
      "conversions": { "kg": 1, "caja 5 kg": 5 }
    }
  ]
}
~~~

Sin una equivalencia expresa, cajas, kilos y unidades se mantienen separados.
Los productos sin catalogar conservan una identidad basada en codigo/descripcion.
Para reaplicar catalogos tras corregirlos, usa organize y report; no se paga de
nuevo la extraccion.

## 4. Descargar los PDF

~~~powershell
npm run orders -- check-mail
npm run orders -- download
~~~

check-mail solo comprueba autenticacion, carpetas y modo de lectura.
download consulta inicialmente los ultimos 90 dias y hasta 200 mensajes nuevos
por ejecucion. No manda nada a OpenAI. Para descargar historico, configura:

~~~dotenv
MAIL_SINCE=2026-01-01
MAIL_UNTIL=
MAIL_FOLDERS=INBOX
MAX_MESSAGES_PER_RUN=200
~~~

MAIL_UNTIL, si se configura, es inclusiva. Puedes indicar varias carpetas IMAP
separadas por comas. Repitelo mientras pendingMessages sea mayor que cero.
El programa no presupone que los mensajes no leidos son los unicos pedidos.

Por defecto descarga todos los adjuntos PDF y la IA distingue los documentos
comerciales despues. Para reducir candidatos, usa MAIL_MATCH_MODE=keywords
y MAIL_KEYWORDS; el filtro mira asunto y nombre del adjunto y puede omitir
documentos que no contengan las palabras configuradas. Se registran mensajes
demasiado grandes y adjuntos invalidos; no se cuenta ese material como procesado
completamente. El comando status muestra errores de extraccion.

Para probar con archivos locales, sin IMAP:

~~~powershell
npm run orders -- import --input="C:\Carpeta\PDF-o-EML"
~~~

Importa PDF y correos .eml de esa carpeta, sin recorrer subcarpetas.

## 5. Extraer con OpenAI

~~~powershell
npm run orders -- extract --limit=20
npm run orders -- status
~~~

Envia cada PDF al modelo mediante Responses API con salida estructurada validada.
Admite texto e imagen de las paginas, incluidos PDF escaneados legibles. Extrae
tipo/numero/fecha, cliente, moneda, lineas, cantidades, unidades e importes.
No envia el cuerpo completo del correo. La fuente PDF se trata como datos, no
como instrucciones. Usa store:false; esto no promete retencion cero del proveedor.

Los valores ausentes son null. Documentos incompletos, incoherentes, con cliente
ambiguo, importe no conciliado o baja confianza quedan en needs_review.
La estimacion de confianza del modelo no garantiza exactitud: conviene comprobar
una muestra real antes de usar cifras comercialmente. Los PDF con varios
documentos independientes, cifrados o ilegibles requieren revision.

La clave API utiliza la facturacion API correspondiente. MAX_API_DOCUMENTS_PER_RUN
limita documentos por ejecucion, no euros. El SDK puede reintentar errores
transitorios hasta dos veces. No se realizan llamadas pagadas con demo o test.
Si el PDF ya tiene extraccion cacheada, no se vuelve a enviar automaticamente.
El hash del PDF evita repeticion fisica; el numero/tipo/cliente/ano y contenido
comercial detectan documentos duplicados o versiones en conflicto.

Para automatizar una ejecucion manual completa:

~~~powershell
npm run orders -- run
~~~

Si hay backlog de correos, run pide repetir la descarga antes de extraer.
No significa que este instalado como servicio ni tarea diaria.

## 6. Revision y duplicados

Los JSON originales de extraccion estan en extractions. Tras comprobar el PDF,
puedes corregir ese JSON local conservando la estructura y ejecutar organize.
No cambies el PDF ni su hash.

~~~powershell
npm run orders -- organize
npm run orders -- review --id=SHA256_COMPLETO --approve --reason="Comprobado con PDF original"
npm run orders -- review --id=SHA256_COMPLETO --reject --reason="Documento no valido"
~~~

La aprobacion queda ligada al contenido exacto de la extraccion. Un cambio exige
revisar otra vez. Dos versiones distintas del mismo numero se excluyen hasta
seleccionar una version; copias equivalentes solo se cuentan una vez.
Una factura de proveedor sigue siendo compra; una aprobacion no la convierte
en venta. Se tendria que corregir el sentido comercial si fue extraido mal.

## 7. Estadisticas

~~~powershell
npm run orders -- report --basis=order
npm run orders -- report --basis=invoice --from=2026-01-01 --to=2026-12-31
~~~

Genera JSON y HTML local. Incluye:

- Documentos, importes y media por moneda.
- Clientes, sectores y evolucion mensual de cada uno.
- Productos habituales, cantidades por unidad y valor neto documentado.
- Frecuencia media entre dias con compras observadas por cliente.
- Productos que aparecen o no se incluyen en el documento siguiente.
- Cambios de cantidades de un producto entre documentos consecutivos.
- Datos pendientes, errores y limitaciones de cobertura.

Nunca suma pedidos con sus facturas. Una factura no prueba el pago. Abonos y
albaranes se conservan, pero quedan fuera de las cifras de pedidos/facturas.
La ausencia de un producto en un pedido no demuestra que el cliente haya
dejado de comprarlo definitivamente. Si cambian los nombres y no se actualiza
el catalogo, pueden aparentar productos distintos.

No sumar monedas o unidades diferentes. Antes de comparar sectores, clasifica
los clientes; las estadisticas se basan en los PDF realmente disponibles.

## Operacion y recuperacion

Solo se permite una ejecucion por carpeta de datos. .run.lock contiene el PID.
Tras un cierre inesperado, comprueba que ese proceso ya no existe antes de
retirar el bloqueo; no borres state.json ni la carpeta de extracciones para
reintentar. Ante un error, la CLI imprime categorias resumidas, no contrasenas
ni respuestas completas del proveedor.

Los mensajes demasiado grandes o con adjuntos invalidos quedan en state.json;
para reintentarlos despues de corregir los limites, elimina solo su entrada
en messages mediante una revision controlada y con copia de seguridad.
La descarga no marca mensajes como leidos ni los mueve a otras carpetas.

Esta version conserva el indice en JSON, con escrituras atomicas y exclusion
entre procesos. Para historicos muy grandes se puede migrar a una base de datos
sin cambiar los contratos de extraccion e informe. No hay un conector MCP de
pedidos registrado: la primera version se ejecuta por CLI y genera archivos.

## Comprobaciones

~~~powershell
npm test
~~~

Las pruebas usan correos MIME y PDF sinteticos, IMAP y OpenAI simulados. No
demuestran aun acceso al correo tic ni precision sobre vuestras facturas reales.

Referencias:
- https://imapflow.com/docs/api/imapflow-client/
- https://nodemailer.com/extras/mailparser
- https://developers.openai.com/api/docs/guides/file-inputs
- https://developers.openai.com/api/docs/guides/structured-outputs

## Reglas comerciales confirmadas

En la carpeta privada de datos, config/order-rules.json permite confirmar que determinados clientes hoteleros envian pedidos a UCO y operan en EUR. La regla solo coincide con documentos order que contengan el CIF de UCO y uno de los CIF de clientes configurados entre emisor y destinatario. No se aplica a facturas ni a otros proveedores. Rellena la moneda solo si esta ausente; una moneda explicita distinta exige revision.

Cada regla requiere id, business_tax_ids, customer_tax_ids, currency, confirmedByUser: true y reason. confirmedAt registra la confirmacion. No incluyas claves API en ese archivo. Varias reglas coincidentes exigen revision.

organize reaplica estas reglas a extracciones existentes sin llamadas API. Los JSON originales de extractions no se modifican; los JSON por cliente y state.json incluyen ruleAdjustments con valor original, nuevo valor y motivo. Las aprobaciones se vinculan a los datos efectivos tras aplicar reglas.

## PDF bloqueados y observaciones

Los errores locales de validacion de PDF se guardan como blocked_pdf y no se reintentan en cada lote. No se envian a OpenAI. organize migra los errores de validacion ya registrados; status separa blockedPdfs de los errores de API. remaining excluye los bloqueados, que se muestran por separado en blocked.

Tras revisar el original y resolver el problema o ajustar un limite, usa npm run orders -- retry-pdf --id=SHA256 --reason="Motivo del reintento". Esto solo habilita el siguiente intento, sin llamar a la API. Si creas un PDF corregido distinto, importalo como archivo nuevo y conserva el original. No edites un PDF existente asociado a su SHA256.

Las observaciones antiguas solo se consideran informativas cuando coinciden exactamente con frases conocidas; el texto desconocido y las dudas siguen exigiendo revision. Se conservan en la extraccion original y en informationalNotes del JSON organizado. La ausencia de moneda sigue bloqueando sin una regla confirmada; no se asigna EUR a nuevos clientes automaticamente.

## Cruzar estadisticas de correos con clientes

El proyecto estadistica-correos-clientes genera resultados privados que no estan en GitHub. Su resumen.json contiene ranking de direcciones y evolucion diaria, sin nombres de personas. Para cruzarlo con este proyecto:

~~~powershell
npm run orders -- enrich-customers --input="C:/ruta/resultados/analisis/resumen.json"
~~~

Funciona localmente, sin IMAP ni OpenAI. Guarda reports/clients/clientes-correos.html y communication.json en la carpeta privada de datos. Distingue correo confirmado en catalogo, candidato observado en PDF aceptado, ambiguo y sin asociar. No modifica customers.json ni asigna sector o razon social desde el dominio. Si un remitente esta asociado a varios clientes queda ambiguo. Confirmar candidatos requiere revisar y editar emails del catalogo; un conflicto con los PDF sigue siendo ambiguo. Reejecuta el comando tras extraer mas pedidos o editar el catalogo.

Muestra correo, dominio, nombre de cliente ya documentado, cantidad de mensajes y primera/ultima fecha observada cuando existe serie diaria. Los mensajes no equivalen a pedidos ni ventas. Los intervalos del analisis de correo y los pedidos pueden ser distintos. No sumes por remitente como si fueran mensajes unicos. El origen se identifica por nombre de archivo, SHA256 y fecha de importacion. Los datos y nombres de clientes quedan fuera de GitHub.

## Extraccion paralela y continua

~~~powershell
npm run orders -- extract --limit=20 --concurrency=3
npm run orders -- extract --all --concurrency=3
~~~

--all procesa todos los PDF pendientes sin repetir comandos y anula expresamente el limite de documentos por ejecucion del .env. No se combina con --limit. Tiene coste de API para todos los PDF procesados. No reduce por si mismo el precio por documento. --concurrency permite de 1 a 5 solicitudes simultaneas (predeterminado EXTRACTION_CONCURRENCY=2). Si falta cuota disponible, reduce la concurrencia. El SDK mantiene sus reintentos limitados; tras un error final 401, 403, 404, 429 o 5xx, el programa deja de iniciar solicitudes y termina las que ya estan en curso.

Muestra progreso por documento, conserva la cache y serializa las escrituras del estado. Los bloqueados se omiten. remaining cuenta todos los pendientes sin bloqueo, incluidos errores recuperables. Ctrl+C una vez solicita una parada ordenada: espera al resumen para conservar las llamadas en curso. Un cierre forzado puede dejar un bloqueo pendiente y alguna respuesta en vuelo sin guardar. Reejecutar retoma los PDF sin extraccion. El informe se actualiza despues mediante report.

## Copias compatibles de PDF recuperados

Algunos PDF cifrados se abren con contrasena vacia, pero pdf-lib los rechaza. Una revision local puede generar copias sin cifrado conservando el original. Solo se habilitan despues de verificar paginas, dimensiones, contenido y texto; los documentos con firma o contrasena requerida necesitan otra revision.

Cada copia se registra en preparedPdf con ruta privada, SHA256 de copia y original, metodo y fecha. La extraccion verifica ambas huellas, utiliza la copia y conserva la identidad del original: no se importa como otro pedido. La cache registra inputPdfSha256 e inputPreparation para trazabilidad. No edites directamente los PDF registrados. La recuperacion local no llama a OpenAI; extraer sus datos posteriormente si utiliza la API.

## Clasificar todos los PDF por cliente y establecimiento

~~~powershell
npm run orders -- classify-customers
~~~

Requiere que todos los PDF esten extraidos. Usa contacts/communication-source.json, creado con enrich-customers; no cambia el repositorio estadistica-correos-clientes ni realiza llamadas API. Crea una copia organizada en clientes-clasificados/FECHA-ID y actualiza clientes-clasificados/index.html. Cada ejecucion crea una instantanea nueva y conserva las anteriores.

Los grupos se basan en CIF extraido; sin CIF, en nombre exacto normalizado. Dentro de cada grupo, sedes conserva por separado los nombres observados. Variantes del mismo hotel pueden aparecer separadas: no se fusionan por similitud ni se afirma que cada variante sea un establecimiento distinto. Los documentos quedan en pdfs y json; en los PDF recuperados se conserva tambien una copia de original en originales. Las rutas cortas facilitan su apertura en Windows.

Los documentos de identidad incierta se apartan en _revision-identidad. Compras a proveedores y otros documentos quedan en _otros-documentos segun su clasificacion extraida. No se eliminan fuentes ni se cambian estados financieros. Los JSON incluyen procedencia y motivos de revision.

El indice incluye buscador por nombre, CIF y correo; filtros de sector propuesto; volumen de documentos y estados; ranking de remitentes con candidatos, direcciones compartidas e internos UCO. El sector derivado de nombre o dominio es solo propuesto y no se incorpora al catalogo sin confirmar. El recuento documental puede incluir duplicados y documentos por revisar, marcados con su estado; no equivale a ventas. propuestas-clientes.json permite revisar el catalogo propuesto, excluyendo correos internos y compartidos de candidate_emails.

## Revision local de observaciones

Las notas informativas revisadas pueden registrarse en noteReviewHistory con texto exacto, motivo, evidencia y huella de todos los datos efectivos. No se modifica la extraccion original ni se inventan importes. La revision queda invalidada si cambian los datos. Solo resuelve esas observaciones; las comprobaciones de cantidades, fechas, identidad, coherencia de importes y duplicados siguen activas. Los JSON organizados guardan resolvedReviewNotes con la trazabilidad.

## Moneda general de los pedidos

La confirmacion global del usuario se guarda en config/order-rules.json de la carpeta privada de datos, bajo order_currency con currency: EUR, id, confirmedByUser, confirmedAt y reason. Completa solo currency ausente en documentos order, de cualquier cliente. No cambia cantidades, importes, sector, cliente ni sentido comercial. Una moneda explicita diferente se conserva y exige revision. Las facturas no entran en esta regla. ruleAdjustments conserva el valor original y la regla aplicada. organize/report reaplican la politica sin llamadas API.

### Catálogo parcial y kilos por caja

`npm run orders -- import-products --input="RUTA/catalogo.json"` importa la lista de reference, productName, format y price. Conserva los productos y alias existentes y guarda una copia previa del catálogo. Los precios quedan como referencia sin base identificada y no sustituyen los importes de los PDF.

Las conversiones caja→kg proceden de las fichas revisadas en `resources/uco-packaging-verified.json`. En los productos importados se exige referencia y descripción exactas; las coincidencias solo por código se proponen en `reports/catalogo/revision.json`. PQ y paquete conservan su unidad. El formato del JSON por sí solo no confirma kg por caja ni el número de paquetes interiores. Reaplica con `npm run orders -- report`, sin llamadas a OpenAI. Las observaciones contradictorias siguen pendientes de revisión.

Las correcciones de cantidad/unidad confirmadas por el usuario se conservan en lineCorrectionHistory del documento, ligadas al ID y a la huella exacta de sus datos. No alteran PDF ni extracción. Se aplican antes de recalcular informes y carpetas; las comprobaciones de fechas, identidad e importes siguen activas.

Para obtener evidencia del catálogo público: `node scripts/catalogo-web.mjs`. Guarda las fichas y sus huellas en la carpeta privada de datos. El cruce conserva diferencias de nombre y formato, y exige descripción corroborada además de referencia numérica. Las discrepancias entre web y JSON no autorizan conversiones de envase. Las correcciones verificadas en PDF se registran como `verifiedFromSource`, separadas de las confirmaciones personales del usuario. Los historiales y revisiones con datos reales permanecen en la carpeta privada.

## Relecturas verificadas y moneda de facturas

Las revisiones completas se guardan en documentRevisionHistory, ligadas al documento y a la huella exacta de su entrada. Pueden recuperar filas omitidas o importes leídos incorrectamente, conservando la extracción original. Las comprobaciones de cantidades y sumas siguen activas. La verificación visual se registra por línea; no modifica la confianza original del modelo. Las anotaciones de embalaje solo se enlazan si se demuestra que no son productos independientes.

La regla invoice_currency se configura aparte de order_currency, exige confirmación e identificación fiscal del emisor UCO y conserva monedas extranjeras explícitas como conflictos. Las solicitudes de devolución negativas verificadas se guardan aparte y se excluyen del informe de pedidos nuevos.

Consultar docs/CONTINUAR.md para el estado de continuidad.
