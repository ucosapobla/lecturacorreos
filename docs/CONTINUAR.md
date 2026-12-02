# Punto de continuación

El código incluye descarga IMAP reanudable, extracción paralela, recuperación de PDF mediante copias verificadas, clasificación por cliente y establecimiento, cruce de catálogo público y revisión con trazabilidad.

Las revisiones completas de documentos y la separación de solicitudes de devolución tienen pruebas, pero la aplicación de la tercera tanda a los datos reales quedó pendiente al detener el trabajo. Antes de continuar, leer el punto de continuación privado bajo ORDERS_DATA_DIR/reports/revision-documentos/tanda-03/continuacion.json. Allí están las confirmaciones y las fuentes; no se publican en GitHub.

Ejecutar npm ci y npm test. Los PDF, estados, catálogos privados, credenciales y correos permanecen en la carpeta local de datos. No reconstruirlos desde ejemplos ni repetir extracción de pago cuando ya existe caché.

Las reglas de moneda de facturas requieren invoice_currency en el archivo privado de reglas, con identificación del emisor propio y confirmación del usuario. No se aplica por defecto a facturas de proveedores. Los documentos con devolución no se convierten en ventas positivas ni en abonos contables.
