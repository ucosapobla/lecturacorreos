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
